import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import { shipUpdateBranch } from './git-ship-update'

const NO_GH = '/nonexistent/gh'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.email=t@t', '-c', 'user.name=t', ...args], { cwd, encoding: 'utf8' }).trim()

function tmp(prefix: string): string {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)))
}

function commit(dir: string, file: string, text: string, message: string): string {
  fs.writeFileSync(path.join(dir, file), text)
  git(dir, 'add', file)
  git(dir, 'commit', '-q', '-m', message)

  return git(dir, 'rev-parse', 'HEAD')
}

/** A fake gh: `pr list` answers with `merged` as JSON; every call's argv is logged. */
function fakeGh(merged: { number: number; headRefOid: string }[]): { bin: string; calls: () => string[] } {
  const dir = tmp('update-gh-')
  const log = path.join(dir, 'calls.log')
  const answer = path.join(dir, 'merged.json')
  const bin = path.join(dir, 'gh')

  fs.writeFileSync(answer, JSON.stringify(merged))
  fs.writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${log}"\ncase "$1 $2" in "pr list") cat "${answer}" ;; esac\n`)
  fs.chmodSync(bin, 0o755)

  return { bin, calls: () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : []) }
}

/**
 * The squash trap this feature exists for: PR #1 (feat/a: two commits rewriting x.txt) landed on
 * main as ONE squash commit, while feat/b was branched from feat/a before that and still carries
 * both originals. Replaying them onto the squash conflicts on x.txt; restacking skips them.
 */
function squashTrap() {
  const origin = tmp('update-origin-')
  const seed = tmp('update-seed-')
  const repo = path.join(tmp('update-clone-'), 'repo')

  git(origin, 'init', '-q', '--bare', '-b', 'main')
  git(seed, 'init', '-q', '-b', 'main')
  commit(seed, 'a.txt', 'a\n', 'root')
  git(seed, 'remote', 'add', 'origin', origin)
  git(seed, 'push', '-q', 'origin', 'main')
  git(path.dirname(repo), 'clone', '-q', origin, 'repo')

  git(repo, 'switch', '-q', '-c', 'feat/a')
  commit(repo, 'x.txt', 'one\n', 'A1')
  const prHead = commit(repo, 'x.txt', 'two\n', 'A2')

  git(repo, 'switch', '-q', '-c', 'feat/b')
  commit(repo, 'b.txt', 'b\n', 'B1')
  git(repo, 'push', '-q', '-u', 'origin', 'feat/b')

  // GitHub's squash merge of PR #1: main gets one commit with feat/a's end state.
  git(seed, 'pull', '-q', 'origin', 'main')
  commit(seed, 'x.txt', 'two\n', 'Add x (#1)')
  git(seed, 'push', '-q', 'origin', 'main')

  // The repo's origin reads as a GitHub repo (so gh is asked) while pushes land in the bare one.
  git(repo, 'config', `url.${origin}.insteadOf`, 'https://github.com/me/app.git')
  git(repo, 'remote', 'set-url', 'origin', 'https://github.com/me/app.git')

  return { origin, prHead, repo }
}

test('after a squash merge, update restacks: drops the merged originals, replays the rest, force-pushes', async () => {
  const { origin, prHead, repo } = squashTrap()
  const gh = fakeGh([{ headRefOid: prHead, number: 1 }])

  const result = await shipUpdateBranch(repo, {}, 'git', gh.bin)

  assert.deepEqual(result, {
    base: 'origin/main',
    conflicts: [],
    dropped: 2,
    pushed: true,
    replayed: 1,
    restackedFrom: 1,
    status: 'updated'
  })
  assert.deepEqual(git(origin, 'log', '--format=%s', 'main..feat/b').split('\n'), ['B1'])
  assert.equal(git(origin, 'show', 'feat/b:x.txt'), 'two')
  assert.ok(gh.calls()[0].startsWith('pr list --repo me/app --state merged --base main'))
})

test('a real conflict aborts the rebase: the checkout is unchanged and the files are reported', async () => {
  const { repo } = squashTrap()
  const before = git(repo, 'rev-parse', 'HEAD')

  // No gh: nothing names the squash, so the originals replay onto it and collide on x.txt.
  const result = await shipUpdateBranch(repo, {}, 'git', NO_GH)

  assert.equal(result.status, 'conflicts')
  assert.deepEqual(result.conflicts, ['x.txt'])
  assert.equal(result.pushed, false)
  assert.equal(git(repo, 'rev-parse', 'HEAD'), before)
  assert.equal(git(repo, 'status', '--porcelain'), '')
  assert.ok(!fs.existsSync(path.join(repo, '.git', 'rebase-merge')))
})

test('a branch merely behind its base rebases plainly, then reads as up to date', async () => {
  const { prHead, repo } = squashTrap()
  const gh = fakeGh([{ headRefOid: prHead, number: 1 }])

  // Branched from main before the squash landed, carrying none of PR #1's commits: nothing to restack.
  git(repo, 'switch', '-q', '-c', 'feat/c', 'origin/main')
  commit(repo, 'c.txt', 'c\n', 'C1')

  const first = await shipUpdateBranch(repo, { base: 'main' }, 'git', gh.bin)

  assert.deepEqual(
    { ...first, conflicts: first.conflicts.length },
    {
      base: 'origin/main',
      conflicts: 0,
      dropped: 0,
      pushed: false,
      replayed: 1,
      restackedFrom: null,
      status: 'updated'
    }
  )
  assert.equal(git(repo, 'show', 'HEAD:x.txt'), 'two')
  assert.equal((await shipUpdateBranch(repo, { base: 'main' }, 'git', gh.bin)).status, 'up-to-date')
})

test('uncommitted changes and a detached HEAD are refused before anything moves', async () => {
  const { repo } = squashTrap()

  fs.writeFileSync(path.join(repo, 'b.txt'), 'edited\n')
  await assert.rejects(shipUpdateBranch(repo, {}, 'git', NO_GH), /Commit or stash/)
  git(repo, 'checkout', '-q', '--', 'b.txt')
  git(repo, 'checkout', '-q', '--detach')
  await assert.rejects(shipUpdateBranch(repo, {}, 'git', NO_GH), /Check out a branch/)
})

test('an option-looking base is rejected', async () => {
  const { repo } = squashTrap()

  await assert.rejects(shipUpdateBranch(repo, { base: '--upload-pack=x' }, 'git', NO_GH), /Invalid base branch/)
})
