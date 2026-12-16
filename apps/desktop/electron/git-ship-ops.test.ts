import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import { rollupChecks } from './git-review-ops'
import {
  createPrArgs,
  githubRepoOf,
  mapChecks,
  mapPr,
  mergeArgs,
  shipCreateBranch,
  shipCreatePr,
  shipDisableAutoMerge,
  shipMergePr,
  shipPrContext,
  shipPull,
  shipStatus
} from './git-ship-ops'

const NO_GH = '/nonexistent/gh'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' })

function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
}

function commit(dir: string, file: string, text: string, message: string) {
  fs.writeFileSync(path.join(dir, file), text)
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', message)
}

/** A clone of a bare origin whose default branch is main, with one shared commit. */
function clonedRepo(): { origin: string; repo: string } {
  const origin = tmp('ship-origin-')
  const seed = tmp('ship-seed-')
  const repo = path.join(tmp('ship-clone-'), 'repo')

  git(origin, 'init', '-q', '--bare', '-b', 'main')
  git(seed, 'init', '-q', '-b', 'main')
  commit(seed, 'a.txt', 'a\n', 'root')
  git(seed, 'remote', 'add', 'origin', origin)
  git(seed, 'push', '-q', 'origin', 'main')
  git(path.dirname(repo), 'clone', '-q', origin, 'repo')

  return { origin, repo }
}

test('status on the default branch: tracked, clean, no PR lookup', async () => {
  const { repo } = clonedRepo()
  const status = await shipStatus(repo, 'git', NO_GH)

  assert.ok(status)
  assert.equal(status.branch, 'main')
  assert.equal(status.defaultBranch, 'main')
  assert.equal(status.upstream, 'origin/main')
  assert.equal(status.hasOrigin, true)
  assert.deepEqual([status.ahead, status.behind, status.aheadOfDefault, status.changed], [0, 0, 0, 0])
  assert.equal(status.ghReady, false)
  assert.equal(status.pr, null)
})

test('status on an unpushed feature branch with work: no upstream, ahead of default, changes counted', async () => {
  const { repo } = clonedRepo()

  await shipCreateBranch(repo, 'feat/x', 'git')
  commit(repo, 'b.txt', 'b\n', 'feat')
  commit(repo, 'c.txt', 'c\n', 'feat 2')
  fs.writeFileSync(path.join(repo, 'dirty.txt'), 'x\n')
  fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n')

  const status = await shipStatus(repo, 'git', NO_GH)

  assert.ok(status)
  assert.equal(status.branch, 'feat/x')
  assert.equal(status.upstream, null)
  assert.equal(status.aheadOfDefault, 2)
  assert.equal(status.changed, 2)
  assert.deepEqual([status.ahead, status.behind], [0, 0])
})

test('status counts behind the upstream, and pull fast-forwards it', async () => {
  const { origin, repo } = clonedRepo()
  const other = path.join(tmp('ship-other-'), 'other')

  git(path.dirname(other), 'clone', '-q', origin, 'other')
  commit(other, 'z.txt', 'z\n', 'upstream work')
  git(other, 'push', '-q', 'origin', 'main')
  git(repo, 'fetch', '-q')

  assert.equal((await shipStatus(repo, 'git', NO_GH))?.behind, 1)

  await shipPull(repo, 'git')

  assert.equal((await shipStatus(repo, 'git', NO_GH))?.behind, 0)
  assert.ok(fs.existsSync(path.join(repo, 'z.txt')))
})

test('pull refuses a diverged branch instead of merging', async () => {
  const { origin, repo } = clonedRepo()
  const other = path.join(tmp('ship-other-'), 'other')

  git(path.dirname(other), 'clone', '-q', origin, 'other')
  commit(other, 'z.txt', 'z\n', 'theirs')
  git(other, 'push', '-q', 'origin', 'main')
  commit(repo, 'y.txt', 'y\n', 'ours')

  await assert.rejects(shipPull(repo, 'git'))
  assert.equal(git(repo, 'rev-list', '--count', 'HEAD').trim(), '2')
})

test('createBranch carries uncommitted work and rejects a bad name', async () => {
  const { repo } = clonedRepo()

  fs.writeFileSync(path.join(repo, 'wip.txt'), 'wip\n')

  assert.deepEqual(await shipCreateBranch(repo, 'hermes/new-thing', 'git'), { branch: 'hermes/new-thing' })
  assert.equal(git(repo, 'branch', '--show-current').trim(), 'hermes/new-thing')
  assert.ok(fs.existsSync(path.join(repo, 'wip.txt')))
  await assert.rejects(shipCreateBranch(repo, 'bad..name', 'git'), /Invalid branch name/)
})

test('prContext reads the branch commits and diff against the remote default', async () => {
  const { repo } = clonedRepo()

  await shipCreateBranch(repo, 'feat/ctx', 'git')
  commit(repo, 'feature.txt', 'hello\n', 'Add feature file')

  const ctx = await shipPrContext(repo, null, 'git')

  assert.match(ctx.commits, /Add feature file/)
  assert.match(ctx.diff, /\+hello/)
  assert.doesNotMatch(ctx.commits, /root/)
})

test('status is null off-repo', async () => {
  assert.equal(await shipStatus(tmp('ship-norepo-'), 'git', NO_GH), null)
})

test('mapChecks: failure beats pending beats success; skipped counts nowhere', () => {
  const checks = mapChecks([
    { conclusion: 'SUCCESS', detailsUrl: 'u1', name: 'build', status: 'COMPLETED' },
    { conclusion: 'SKIPPED', name: 'deploy', status: 'COMPLETED' },
    { name: 'lint', status: 'IN_PROGRESS' },
    { context: 'ci/legacy', state: 'PENDING', targetUrl: 'u2' }
  ])

  assert.equal(checks.state, 'pending')
  assert.deepEqual([checks.passed, checks.failed, checks.pending], [1, 0, 2])
  assert.deepEqual(checks.items[0], { name: 'build', state: 'success', url: 'u1' })
  assert.equal(checks.items[1].state, 'skipped')
  assert.equal(mapChecks([...[{ context: 'x', state: 'ERROR' }]]).state, 'failure')
  assert.equal(mapChecks([{ conclusion: 'CANCELLED', name: 'y', status: 'COMPLETED' }]).state, 'failure')
  assert.equal(mapChecks(null).state, 'none')
})

test('mapPr normalises gh enums', () => {
  const pr = mapPr({
    baseRefName: 'main',
    headRefName: 'feat',
    isDraft: true,
    mergeable: 'CONFLICTING',
    number: 7,
    reviewDecision: '',
    state: 'MERGED',
    statusCheckRollup: [],
    title: 'T',
    url: 'https://github.com/o/r/pull/7'
  })

  assert.equal(pr.state, 'merged')
  assert.equal(pr.mergeable, 'conflicting')
  assert.equal(pr.reviewDecision, 'none')
  assert.equal(pr.draft, true)
  assert.equal(pr.checks.state, 'none')
  assert.equal(mapPr({ mergeable: 'UNKNOWN', reviewDecision: 'APPROVED' }).mergeable, 'unknown')
  assert.equal(mapPr({ reviewDecision: 'APPROVED' }).reviewDecision, 'approved')
})

test('mergeArgs never deletes the branch locally; createPrArgs fills or titles', () => {
  assert.deepEqual(mergeArgs(12, 'squash'), ['pr', 'merge', '12', '--squash'])
  assert.deepEqual(mergeArgs(12, 'squash', ['--repo', 'o/r'], true), [
    'pr',
    'merge',
    '12',
    '--repo',
    'o/r',
    '--squash',
    '--auto'
  ])
  assert.ok(!mergeArgs(12, 'merge').includes('--delete-branch'))
  assert.throws(() => mergeArgs(1, 'yolo' as never))
  assert.deepEqual(createPrArgs('feat', {}), ['pr', 'create', '--head', 'feat', '--fill'])
  assert.deepEqual(createPrArgs('feat', { base: 'dev', body: 'B', draft: true, title: 'T' }), [
    'pr',
    'create',
    '--head',
    'feat',
    '--title',
    'T',
    '--body',
    'B',
    '--draft',
    '--base',
    'dev'
  ])
})

test('rollupChecks maps the PR badge state', () => {
  const node = (state?: string) => ({
    commits: { nodes: [{ commit: { statusCheckRollup: state ? { state } : null } }] }
  })

  assert.equal(rollupChecks(node('SUCCESS')), 'success')
  assert.equal(rollupChecks(node('ERROR')), 'failure')
  assert.equal(rollupChecks(node('EXPECTED')), 'pending')
  assert.equal(rollupChecks(node()), 'none')
  assert.equal(rollupChecks({}), 'none')
})

/** A fake gh that logs its argv (one line per call) and answers pr create with a PR url. */
function fakeGh(): { bin: string; calls: () => string[][] } {
  const dir = tmp('ship-gh-')
  const log = path.join(dir, 'calls.log')
  const bin = path.join(dir, 'gh')

  fs.writeFileSync(
    bin,
    `#!/bin/sh\nprintf '%s\\037' "$@" >> "${log}"\necho >> "${log}"\n` +
      `case "$1 $2" in "pr create") echo https://github.com/me/fork/pull/3 ;; "pr view") echo feat/fork ;; esac\n`
  )
  fs.chmodSync(bin, 0o755)

  const calls = () =>
    fs.existsSync(log)
      ? fs
          .readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map(line => line.split('\x1f').filter(Boolean))
      : []

  return { bin, calls }
}

test('in a fork, PR commands target the repo the branch pushes to, never the upstream parent', async () => {
  const { origin, repo } = clonedRepo()

  // origin reads as github.com/me/fork (rewritten to the local bare repo), upstream as the parent.
  git(repo, 'config', `url.${origin}.insteadOf`, 'https://github.com/me/fork.git')
  git(repo, 'remote', 'set-url', 'origin', 'https://github.com/me/fork.git')
  git(repo, 'remote', 'add', 'upstream', 'https://github.com/parent/repo.git')
  await shipCreateBranch(repo, 'feat/fork', 'git')
  commit(repo, 'f.txt', 'f\n', 'fork work')

  const gh = fakeGh()
  const created = await shipCreatePr(repo, { body: 'B', title: 'T' }, 'git', gh.bin)

  assert.deepEqual(created, { number: 3, url: 'https://github.com/me/fork/pull/3' })
  await shipMergePr(repo, { deleteBranch: false, method: 'squash', number: 3 }, 'git', gh.bin)

  const [create, merge] = gh.calls()

  assert.deepEqual(create.slice(0, 4), ['pr', 'create', '--repo', 'me/fork'])
  assert.deepEqual(merge, ['pr', 'merge', '3', '--repo', 'me/fork', '--squash'])
  assert.ok(gh.calls().every(call => !call.includes('parent/repo')))
})

test('githubRepoOf reads https, ssh and scp-style GitHub remotes only', () => {
  assert.equal(githubRepoOf('https://github.com/me/fork.git'), 'me/fork')
  assert.equal(githubRepoOf('https://github.com/me/fork'), 'me/fork')
  assert.equal(githubRepoOf('git@github.com:me/my.repo.git'), 'me/my.repo')
  assert.equal(githubRepoOf('ssh://git@github.com/me/fork.git'), 'me/fork')
  assert.equal(githubRepoOf('https://gitlab.com/me/fork.git'), null)
  assert.equal(githubRepoOf(''), null)
})

test('status counts commits the base has that the branch lacks', async () => {
  const { origin, repo } = clonedRepo()
  const other = path.join(tmp('ship-other-'), 'other')

  await shipCreateBranch(repo, 'feat/behind', 'git')
  commit(repo, 'f.txt', 'f\n', 'feature')
  git(path.dirname(other), 'clone', '-q', origin, 'other')
  commit(other, 'm1.txt', '1\n', 'main 1')
  commit(other, 'm2.txt', '2\n', 'main 2')
  git(other, 'push', '-q', 'origin', 'main')
  git(repo, 'fetch', '-q')

  const status = await shipStatus(repo, 'git', NO_GH)

  assert.equal(status?.behindBase, 2)
})

test('auto-merge arms on GitHub and deletes nothing; disabling it calls --disable-auto', async () => {
  const { origin, repo } = clonedRepo()

  git(repo, 'config', `url.${origin}.insteadOf`, 'https://github.com/me/app.git')
  git(repo, 'remote', 'set-url', 'origin', 'https://github.com/me/app.git')

  const gh = fakeGh()
  const armed = await shipMergePr(repo, { auto: true, deleteBranch: true, method: 'squash', number: 7 }, 'git', gh.bin)

  assert.deepEqual(armed, { autoMerge: true, branchDeleted: false, merged: false })
  await shipDisableAutoMerge(repo, 7, 'git', gh.bin)
  assert.deepEqual(gh.calls(), [
    ['pr', 'merge', '7', '--repo', 'me/app', '--squash', '--auto'],
    ['pr', 'merge', '7', '--repo', 'me/app', '--disable-auto']
  ])
})

test('mapPr reads an armed auto-merge', () => {
  assert.equal(mapPr({ autoMergeRequest: { enabledAt: 'x' }, url: 'u' }).autoMerge, true)
  assert.equal(mapPr({ autoMergeRequest: null, url: 'u' }).autoMerge, false)
})
