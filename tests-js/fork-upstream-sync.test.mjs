// Fork-only (FORK.md): scripts/fork/upstream-sync.mjs against throwaway repos standing in for
// GitHub (`origin`) and NousResearch (`upstream`).
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { afterEach, expect, test } from 'vitest'

import { failedTestFiles, runGuarded } from '../scripts/fork/stall-guard.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SCRIPT = path.join(HERE, '..', 'scripts', 'fork', 'upstream-sync.mjs')

const ENV = {
  ...process.env,
  GIT_AUTHOR_EMAIL: 'me@example.com',
  GIT_AUTHOR_NAME: 'Me',
  GIT_COMMITTER_EMAIL: 'me@example.com',
  GIT_COMMITTER_NAME: 'Me',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1'
}

const dirs = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true })
  }
})

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-sync-'))
  dirs.push(dir)

  return dir
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: ENV }).trim()
}

function commit(cwd, file, text) {
  fs.writeFileSync(path.join(cwd, file), text)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-qm', `${file}: ${text}`)

  return git(cwd, 'rev-parse', 'HEAD')
}

// A commit that lands on a remote's `main` from somewhere else (a merged PR, an upstream commit).
function land(bare, file, text) {
  const clone = fs.mkdtempSync(path.join(path.dirname(bare), 'clone-'))
  git(clone, 'clone', '-q', bare, '.')
  const sha = commit(clone, file, text)
  git(clone, 'push', '-q', 'origin', 'HEAD:main')

  return sha
}

function repos() {
  const root = tempDir()
  const seed = path.join(root, 'seed')
  fs.mkdirSync(seed)
  git(seed, 'init', '-q', '-b', 'main')
  commit(seed, 'base.txt', 'base')

  const origin = path.join(root, 'origin.git')
  const upstream = path.join(root, 'upstream.git')
  const work = path.join(root, 'work')
  git(root, 'clone', '-q', '--bare', seed, origin)
  git(root, 'clone', '-q', '--bare', seed, upstream)
  git(root, 'clone', '-q', origin, work)
  git(work, 'remote', 'add', 'upstream', upstream)
  git(work, 'fetch', '-q', 'upstream')

  return { origin, upstream, work }
}

function sync(work, ...args) {
  const res = spawnSync(process.execPath, [SCRIPT, ...args], { cwd: work, encoding: 'utf8', env: ENV })

  return { status: res.status, stderr: res.stderr, stdout: res.stdout }
}

function syncState(work) {
  return JSON.parse(fs.readFileSync(path.join(work, '.git', 'fork-sync', 'state.json'), 'utf8'))
}

function contains(cwd, commitSha, ref) {
  return spawnSync('git', ['merge-base', '--is-ancestor', commitSha, ref], { cwd, env: ENV }).status === 0
}

test('trial merges upstream onto GitHub main even when the local main is behind it', () => {
  const { origin, upstream, work } = repos()
  const mergedPr = land(origin, 'feature.txt', 'merged on GitHub')
  const upstreamFix = land(upstream, 'upstream.txt', 'fix')

  expect(sync(work, 'trial').status).toBe(0)
  expect(contains(work, mergedPr, 'sync/upstream')).toBe(true)
  expect(contains(work, upstreamFix, 'sync/upstream')).toBe(true)
})

test('apply pushes the merge, then moves a stale local main and the checked-out branch onto it', () => {
  const { origin, upstream, work } = repos()
  land(origin, 'feature.txt', 'merged on GitHub')
  land(upstream, 'upstream.txt', 'fix')
  git(work, 'fetch', '-q', 'upstream')
  // What a rejected earlier sync left behind: local main on a merge GitHub never got.
  git(work, 'checkout', '-q', '-b', 'feat/x')
  git(
    work,
    'branch',
    '-f',
    'main',
    git(work, 'commit-tree', 'upstream/main^{tree}', '-p', 'feat/x', '-p', 'upstream/main', '-m', 'old merge')
  )

  expect(sync(work, 'trial').status).toBe(0)
  const merged = git(work, 'rev-parse', 'sync/upstream')
  const applied = sync(work, 'apply', '--force')

  expect(applied.status).toBe(0)
  expect(git(origin, 'rev-parse', 'main')).toBe(merged)
  expect(git(work, 'rev-parse', 'origin/main')).toBe(merged)
  expect(git(work, 'rev-parse', 'main')).toBe(merged)
  expect(git(work, 'rev-parse', 'HEAD')).toBe(merged)
  expect(JSON.parse(applied.stdout)).toMatchObject({ checkout: 'updated', localMain: 'updated', pushed: true })
})

test('apply refuses when GitHub main moved after the trial, and leaves every local ref alone', () => {
  const { origin, upstream, work } = repos()
  land(upstream, 'upstream.txt', 'fix')
  expect(sync(work, 'trial').status).toBe(0)
  const lateMerge = land(origin, 'late.txt', 'merged after the trial')
  const mainBefore = git(work, 'rev-parse', 'main')

  const applied = sync(work, 'apply', '--force')

  expect(applied.status).toBe(1)
  expect(applied.stderr).toContain('run trial')
  expect(git(work, 'rev-parse', 'main')).toBe(mainBefore)
  expect(git(origin, 'rev-parse', 'main')).toBe(lateMerge)
  expect(syncState(work).state).toBe('blocked')
})

test('trial keeps the sync branch fixes when GitHub main moves on after it', () => {
  const { origin, upstream, work } = repos()
  land(upstream, 'upstream.txt', 'fix')
  expect(sync(work, 'trial').status).toBe(0)
  const syncFix = commit(path.join(work, '.worktrees', 'upstream-sync'), 'fork-fix.txt', 'fixed on the sync branch')
  const lateMerge = land(origin, 'late.txt', 'merged after the trial')

  expect(sync(work, 'trial').status).toBe(0)
  expect(contains(work, syncFix, 'sync/upstream')).toBe(true)
  expect(contains(work, lateMerge, 'sync/upstream')).toBe(true)
})

test('visual refuses on an unverified trial and leaves the sync state alone', () => {
  const { upstream, work } = repos()
  land(upstream, 'upstream.txt', 'fix')
  expect(sync(work, 'trial').status).toBe(0)
  const before = syncState(work)

  const visual = sync(work, 'visual')

  expect(visual.status).toBe(1)
  expect(visual.stderr).toContain('verify first')
  expect(syncState(work)).toEqual(before)
  expect(fs.existsSync(path.join(work, '.worktrees', 'upstream-visual-base'))).toBe(false)
})

test('trial refuses while the local main holds commits GitHub does not have', () => {
  const { upstream, work } = repos()
  land(upstream, 'upstream.txt', 'fix')
  commit(work, 'local.txt', 'never pushed')

  const trial = sync(work, 'trial')

  expect(trial.status).toBe(1)
  expect(trial.stderr).toContain('GitHub')
  expect(syncState(work).state).toBe('blocked')
})

test.skipIf(process.platform === 'win32')(
  'a worker that stops making progress is killed so the run finishes',
  async () => {
    const dir = tempDir()
    const runner = [
      "const { spawn } = require('node:child_process')",
      "console.log('started')",
      "const worker = spawn(process.execPath, ['-e', 'while (true) {}', 'wedged-worker'], { stdio: 'ignore' })",
      "worker.on('exit', () => { console.log('worker gone'); process.exit(3) })"
    ].join('\n')
    const logFile = path.join(dir, 'run.log')

    const res = await runGuarded(process.execPath, ['-e', runner], {
      cwd: dir,
      logFile,
      stallMs: 500,
      stuckPattern: 'wedged-worker',
      timeoutMs: 30_000
    })

    expect(res.status).toBe(3)
    expect(fs.readFileSync(logFile, 'utf8')).toContain('worker gone')
  }
)

test('a file whose worker was killed counts as failed, though Vitest reports it passed', () => {
  const file = (name, status, ...tests) => ({
    assertionResults: tests.map(testStatus => ({ status: testStatus })),
    name: `/repo/apps/desktop/${name}`,
    status
  })
  const report = {
    testResults: [
      file('src/fine.test.ts', 'passed', 'passed', 'skipped', 'todo'),
      file('src/wedged.test.ts', 'passed', 'passed', 'pending'),
      file('src/broken.test.ts', 'failed', 'failed')
    ]
  }

  expect(failedTestFiles(report, '/repo/apps/desktop')).toEqual(['src/broken.test.ts', 'src/wedged.test.ts'])
})
