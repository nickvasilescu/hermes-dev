#!/usr/bin/env node
// Fork upstream sync: bring NousResearch/hermes-agent's `main` into this fork safely.
//
//   node scripts/fork/upstream-sync.mjs status [--fetch]   how far behind `main` is (JSON)
//   node scripts/fork/upstream-sync.mjs trial              merge upstream into a throwaway worktree
//   node scripts/fork/upstream-sync.mjs verify             typecheck, guards and tests on that merge
//   node scripts/fork/upstream-sync.mjs visual             screenshots of the fork's UI before and after that merge
//   node scripts/fork/upstream-sync.mjs apply              push the merge to GitHub's `main`, then bring local refs along
//   node scripts/fork/upstream-sync.mjs clean              drop the worktrees and the sync branch
//
// The merge is built on GitHub's `main` (`origin/main`), not the local branch: fork PRs merge on
// GitHub, and the local `main` only moves when someone pulls or `apply` runs. Nothing here touches
// your checkout until `apply`, and `apply` pushes first: a rejected push leaves every local ref where
// it was. git refuses rather than overwrite uncommitted work. State for the desktop status bar item
// lives in `.git/fork-sync/state.json`; the full report (what's new, what failed) in `report.json`.
// See FORK.md for the daily job that drives this.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { failedTestFiles, runGuarded } from './stall-guard.mjs'

const UPSTREAM = process.env.FORK_SYNC_UPSTREAM_REMOTE || 'upstream'
const UPSTREAM_REF = `${UPSTREAM}/main`
const BASE = 'main'
const ORIGIN = 'origin'
const BASE_REF = `${ORIGIN}/${BASE}`
const SYNC_BRANCH = 'sync/upstream'
// The slowest healthy desktop test file takes about 30 s; a quiet spell this long is a wedged worker.
const VITEST_STALL_MS = 5 * 60_000

const ROOT = path.dirname(
  run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: process.cwd() }).stdout.trim()
)

const DIR = path.join(ROOT, '.git', 'fork-sync')
const LOGS = path.join(DIR, 'logs')
const STATE_FILE = path.join(DIR, 'state.json')
const REPORT_FILE = path.join(DIR, 'report.json')
const WT = path.join(ROOT, '.worktrees', 'upstream-sync')
const BASELINE = path.join(ROOT, '.worktrees', 'upstream-baseline')
const VISUAL_BASE = path.join(ROOT, '.worktrees', 'upstream-visual-base')
const VISUAL_DIR = path.join(DIR, 'visual')
const VISUAL_CHECK = path.join(path.dirname(fileURLToPath(import.meta.url)), 'visual-check.mjs')

function run(cmd, args, { cwd = ROOT, log, timeoutMs = 30 * 60_000, env } = {}) {
  const res = spawnSync(cmd, args, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: timeoutMs
  })

  if (log) {
    fs.mkdirSync(LOGS, { recursive: true })
    fs.writeFileSync(path.join(LOGS, log), `$ ${cmd} ${args.join(' ')}\n${res.stdout ?? ''}${res.stderr ?? ''}`)
  }

  return { ok: res.status === 0, status: res.status, stdout: res.stdout ?? '', stderr: res.stderr ?? '' }
}

// A precondition that isn't met: report it, but leave the sync state as it was.
class Refusal extends Error {}

function git(args, opts) {
  return run('git', args, opts)
}

function must(res, what) {
  if (!res.ok) {
    throw new Error(`${what} failed:\n${(res.stderr || res.stdout).trim().slice(-2000)}`)
  }

  return res.stdout.trim()
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeState(state, extra = {}) {
  fs.mkdirSync(DIR, { recursive: true })
  const next = { ...readJson(STATE_FILE, {}), ...extra, state, updatedAt: new Date().toISOString() }
  fs.writeFileSync(STATE_FILE, `${JSON.stringify(next, null, 2)}\n`)

  return next
}

function writeReport(patch) {
  const next = { ...readJson(REPORT_FILE, {}), ...patch }
  fs.mkdirSync(DIR, { recursive: true })
  fs.writeFileSync(REPORT_FILE, `${JSON.stringify(next, null, 2)}\n`)

  return next
}

function sha(ref, cwd = ROOT) {
  return must(git(['rev-parse', ref], { cwd }), `rev-parse ${ref}`)
}

function count(range, paths = []) {
  return Number(must(git(['rev-list', '--count', range, ...(paths.length ? ['--', ...paths] : [])]), 'rev-list'))
}

function isAncestor(a, b, cwd = ROOT) {
  return git(['merge-base', '--is-ancestor', a, b], { cwd }).ok
}

function fetchRemote(remote) {
  must(git(['fetch', '--quiet', remote, 'main'], { timeoutMs: 10 * 60_000 }), `git fetch ${remote}`)
}

function fetchRemotes() {
  fetchRemote(UPSTREAM)
  fetchRemote(ORIGIN)
}

// Commits on the local `main` that `refs` lack. Merges don't count: a rejected sync's merge commit
// is rebuilt by the next trial, so moving `main` past it loses nothing.
function strandedOnMain(...refs) {
  if (!git(['rev-parse', '--verify', '--quiet', BASE]).ok) {
    return 0
  }

  return Number(must(git(['rev-list', '--count', '--no-merges', BASE, ...refs.map(ref => `^${ref}`)]), 'rev-list'))
}

function status({ fetch }) {
  if (fetch) {
    fetchRemotes()
  }

  return {
    base: BASE_REF,
    baseSha: sha(BASE_REF),
    behind: count(`${BASE_REF}..${UPSTREAM_REF}`),
    desktopBehind: count(`${BASE_REF}..${UPSTREAM_REF}`, ['apps/desktop']),
    state: readJson(STATE_FILE, { state: 'idle' }),
    upstreamSha: sha(UPSTREAM_REF)
  }
}

// What's new, for the Inbox card: commit subjects grouped the way a reader scans them.
function whatsNew(from, to) {
  const subjects = range =>
    must(git(['log', '--no-merges', '--format=%s', range, '--', 'apps/desktop']), 'git log')
      .split('\n')
      .filter(Boolean)

  const desktop = subjects(`${from}..${to}`)
  const pick = re => desktop.filter(s => re.test(s))

  return {
    commits: count(`${from}..${to}`),
    desktopCommits: desktop.length,
    desktopFeatures: pick(/^feat(\(|:)/).slice(0, 40),
    desktopFixes: pick(/^fix(\(|:)/).slice(0, 25),
    otherFeatures: must(
      git(['log', '--no-merges', '--format=%s', `${from}..${to}`, '--', '.', ':!apps/desktop']),
      'git log'
    )
      .split('\n')
      .filter(s => /^feat(\(|:)/.test(s))
      .slice(0, 30)
  }
}

function removeWorktree(dir) {
  if (fs.existsSync(dir)) {
    git(['worktree', 'remove', '--force', dir])
  }

  git(['worktree', 'prune'])
}

function pnpmInstall(cwd, log) {
  return run('pnpm', ['install', '--frozen-lockfile'], { cwd, log, timeoutMs: 20 * 60_000 })
}

function trial() {
  fetchRemotes()
  const stranded = strandedOnMain(BASE_REF, UPSTREAM_REF)

  if (stranded) {
    throw new Error(
      `Local ${BASE} has ${stranded} commit(s) GitHub doesn't: push them or move them to a branch, then run trial again.`
    )
  }

  const upstreamSha = sha(UPSTREAM_REF)
  const behind = count(`${BASE_REF}..${UPSTREAM_REF}`)

  if (behind === 0) {
    writeState('idle', { behind: 0, upstreamSha })

    return { behind: 0, message: `${BASE_REF} already has every upstream commit.` }
  }

  writeState('running', { behind, phase: 'merge', upstreamSha })
  fs.rmSync(LOGS, { force: true, recursive: true })

  // Keep the sync branch when it can carry on: it may hold fixes the agent committed and a resolved
  // conflict. When GitHub's `main` only moved forward since that trial (fork PRs merge there all
  // day), merge it in rather than start over and lose them.
  const previousBase = readJson(REPORT_FILE, {}).from
  const usable =
    fs.existsSync(WT) &&
    git(['rev-parse', '--verify', SYNC_BRANCH]).ok &&
    git(['status', '--porcelain'], { cwd: WT }).stdout.trim() === ''
  const current = usable && isAncestor(BASE_REF, SYNC_BRANCH)
  const catchUp = usable && !current && Boolean(previousBase) && isAncestor(previousBase, BASE_REF)

  if (!current && !catchUp) {
    removeWorktree(WT)
    git(['branch', '-D', SYNC_BRANCH])
    fs.mkdirSync(path.dirname(WT), { recursive: true })
    must(git(['worktree', 'add', '-q', '--no-track', '-b', SYNC_BRANCH, WT, BASE_REF]), 'git worktree add')
  }

  const from = sha(BASE_REF)
  writeReport({
    conflicts: [],
    from,
    startedAt: new Date().toISOString(),
    upstreamSha,
    // A new trial's screenshots come from its own `visual` run, never the last sync's.
    visual: null,
    whatsNew: whatsNew(from, upstreamSha)
  })

  for (const ref of catchUp ? [BASE_REF, UPSTREAM_REF] : [UPSTREAM_REF]) {
    if (!git(['merge', '--no-edit', ref], { cwd: WT, log: 'merge.log' }).ok) {
      const files = git(['diff', '--name-only', '--diff-filter=U'], { cwd: WT }).stdout.split('\n').filter(Boolean)
      writeState('blocked', { phase: 'merge', reason: 'conflict' })
      writeReport({ conflicts: files })

      return {
        conflicts: files,
        worktree: WT,
        message: `Merge conflicts merging ${ref}: resolve them in the worktree, commit, then run trial again.`
      }
    }
  }

  writeState('running', { phase: 'merged' })

  return { behind, merged: sha('HEAD', WT), worktree: WT, message: 'Merged cleanly. Next: verify.' }
}

function findPython() {
  if (process.env.FORK_SYNC_PYTHON) {
    return process.env.FORK_SYNC_PYTHON
  }

  const tools = '/Applications/Hermes Agent.app/Contents/Resources/agent-payload/tools'

  try {
    const dir = fs.readdirSync(tools).find(name => name.startsWith('python-3.'))

    return dir ? path.join(tools, dir, 'bin', 'python3') : null
  } catch {
    return null
  }
}

function findPytest() {
  const py =
    process.env.FORK_SYNC_PYTEST_PYTHON ||
    '/Applications/Hermes Agent.app/Contents/Resources/agent-payload/venv/bin/python3'
  const lib = process.env.FORK_SYNC_PYTEST_LIB || path.join(os.homedir(), 'Library', 'Caches', 'hermes-pytest-lib')

  return fs.existsSync(py) && fs.existsSync(path.join(lib, 'pytest')) ? { lib, py } : null
}

// Vitest's JSON reporter: the test files that failed (a file that fails to load counts). The default
// reporter prints a line per finished file, which is what the stall guard watches. The local binary,
// never `npx`: npx fetches whatever vitest the registry has when node_modules is missing.
async function vitestFailures(cwd, outFile, files = []) {
  fs.rmSync(outFile, { force: true })
  fs.mkdirSync(LOGS, { recursive: true })
  await runGuarded(
    path.join(cwd, 'node_modules', '.bin', 'vitest'),
    ['run', '--reporter=default', '--reporter=json', `--outputFile.json=${outFile}`, ...files],
    {
      cwd,
      logFile: path.join(LOGS, path.basename(outFile).replace('.json', '.log')),
      stallMs: VITEST_STALL_MS,
      stuckPattern: 'vitest/dist/workers',
      timeoutMs: 60 * 60_000
    }
  )
  const report = readJson(outFile, null)

  if (!report) {
    return { error: 'vitest produced no report', failed: null }
  }

  return { failed: failedTestFiles(report, cwd), total: report.numTotalTests, passed: report.numPassedTests }
}

async function verify() {
  if (!fs.existsSync(WT)) {
    throw new Refusal('No sync worktree: run trial first.')
  }

  if (git(['diff', '--name-only', '--diff-filter=U'], { cwd: WT }).stdout.trim()) {
    throw new Refusal('The sync worktree still has merge conflicts.')
  }

  if (!isAncestor(UPSTREAM_REF, 'HEAD', WT)) {
    throw new Refusal(`The sync branch doesn't have ${UPSTREAM_REF} yet: run trial again.`)
  }

  // A merge GitHub's `main` has moved past can't be applied: say so now, not after the test run.
  fetchRemote(ORIGIN)

  if (!isAncestor(BASE_REF, 'HEAD', WT)) {
    throw new Error(`GitHub's ${BASE} moved since the trial: run trial again.`)
  }

  const desktop = path.join(WT, 'apps', 'desktop')
  const upstreamSha = sha(UPSTREAM_REF)
  const checks = {}

  // Here rather than in trial: a resolved conflict can change the lockfile.
  writeState('running', { phase: 'install' })

  if (!pnpmInstall(WT, 'install.log').ok) {
    throw new Error(`pnpm install failed in the sync worktree (${path.join(LOGS, 'install.log')}).`)
  }

  writeState('running', { phase: 'typecheck' })
  checks.typecheck = run('pnpm', ['run', 'typecheck'], { cwd: desktop, log: 'typecheck.log' }).ok

  const python = findPython()
  writeState('running', { phase: 'guards' })
  checks.guards = python
    ? run(python, ['scripts/check', '--only', 'health,desktop-design-tokens'], { cwd: WT, log: 'guards.log' }).ok
    : 'skipped (no Python 3.11+ found; set FORK_SYNC_PYTHON)'

  // Python tests the fork added or changed: the backend half of fork features.
  const forkTests = git(['diff', '--name-only', `${upstreamSha}...HEAD`, '--', 'tests/'], { cwd: WT })
    .stdout.split('\n')
    .filter(file => /test_.*\.py$/.test(file) && fs.existsSync(path.join(WT, file)))
  const pytest = findPytest()
  writeState('running', { phase: 'pytest' })
  checks.pytest = !forkTests.length
    ? 'skipped (no fork Python tests)'
    : pytest
      ? run(pytest.py, ['-m', 'pytest', ...forkTests, '-q', '-p', 'no:cacheprovider'], {
          cwd: WT,
          env: { PYTHONPATH: `${pytest.lib}:.` },
          log: 'pytest.log'
        }).ok
      : 'skipped (pytest not installed; see FORK.md)'

  writeState('running', { phase: 'tests' })
  const tests = await vitestFailures(desktop, path.join(LOGS, 'vitest.json'))
  let forkFailures = tests.failed ?? []
  let flakyFailures = []
  let upstreamFailures = []

  // A file that fails in the full run but passes when re-run on its own (a worker that crashed, a
  // timing race under load) is flaky: reported, but it doesn't block the merge.
  if (forkFailures.length) {
    writeState('running', { phase: 'retry' })
    const retry = await vitestFailures(desktop, path.join(LOGS, 'vitest-retry.json'), forkFailures)
    const stillFailing = new Set(retry.failed ?? forkFailures)
    flakyFailures = forkFailures.filter(file => !stillFailing.has(file))
    forkFailures = forkFailures.filter(file => stillFailing.has(file))
  }

  // A test that fails on plain upstream too is upstream's (or this machine's), not the fork's.
  if (forkFailures.length) {
    writeState('running', { phase: 'baseline' })
    removeWorktree(BASELINE)
    must(git(['worktree', 'add', '-q', '--detach', BASELINE, upstreamSha]), 'git worktree add (baseline)')
    pnpmInstall(BASELINE, 'baseline-install.log')
    const baseDesktop = path.join(BASELINE, 'apps', 'desktop')
    const present = forkFailures.filter(file => fs.existsSync(path.join(baseDesktop, file)))
    const base = present.length
      ? await vitestFailures(baseDesktop, path.join(LOGS, 'vitest-baseline.json'), present)
      : { failed: [] }
    const baseFailed = new Set(base.failed ?? [])
    upstreamFailures = forkFailures.filter(file => baseFailed.has(file))
    forkFailures = forkFailures.filter(file => !baseFailed.has(file))
    removeWorktree(BASELINE)
  }

  checks.tests = tests.failed === null ? false : forkFailures.length === 0
  const green = Object.values(checks).every(value => value === true || String(value).startsWith('skipped'))
  writeReport({
    checks,
    flakyFailures,
    forkFailures,
    merged: sha('HEAD', WT),
    tests: { passed: tests.passed, total: tests.total, error: tests.error },
    upstreamFailures,
    verifiedAt: new Date().toISOString()
  })
  writeState(green ? 'ready' : 'blocked', { phase: 'verified', reason: green ? null : 'checks failed' })

  return { checks, flakyFailures, forkFailures, green, logs: LOGS, upstreamFailures }
}

const visualScreen = screen => ({
  findings: screen.findings.map(f => `${f.severity}: ${f.message}`),
  id: screen.id,
  images: Object.fromEntries(Object.entries(screen.images).map(([side, file]) => [side, path.join(VISUAL_DIR, file)])),
  title: screen.title,
  verdict: screen.verdict
})

// Tests prove the merge runs; this shows whether the fork's UI still looks and applies the way it
// did: the same screens in hidden previews of GitHub's `main` (as of the trial) and of the merge.
// It never changes the sync state: a `broken` verdict is for Nick to judge on the card.
async function visual() {
  if (!fs.existsSync(path.join(WT, 'apps', 'desktop', 'node_modules'))) {
    throw new Refusal('No verified sync worktree: run trial and verify first.')
  }

  const from = readJson(REPORT_FILE, {}).from ?? sha(BASE_REF)
  removeWorktree(VISUAL_BASE)
  must(git(['worktree', 'add', '-q', '--detach', VISUAL_BASE, from]), 'git worktree add (visual base)')

  try {
    if (!pnpmInstall(VISUAL_BASE, 'visual-install.log').ok) {
      throw new Error(`pnpm install failed in the visual base (${path.join(LOGS, 'visual-install.log')}).`)
    }

    const args = ['--base', VISUAL_BASE, '--candidate', WT, '--out', VISUAL_DIR, '--upstream', UPSTREAM_REF]
    const res = run(process.execPath, [VISUAL_CHECK, ...args], { log: 'visual.log', timeoutMs: 20 * 60_000 })
    const report = readJson(path.join(VISUAL_DIR, 'report.json'), null)

    if (!report || ![0, 3].includes(res.status)) {
      throw new Error(`The visual check failed (${path.join(LOGS, 'visual.log')}).`)
    }

    const result = {
      html: path.join(VISUAL_DIR, 'report.html'),
      screens: report.screens.map(visualScreen),
      verdict: report.verdict
    }
    writeReport({ visual: { ...result, checkedAt: report.finishedAt } })

    return result
  } finally {
    removeWorktree(VISUAL_BASE)
  }
}

function apply({ force }) {
  const state = readJson(STATE_FILE, {})

  if (state.state !== 'ready' && !force) {
    throw new Refusal(`Sync state is "${state.state ?? 'idle'}", not "ready": verify first (or pass --force).`)
  }

  fetchRemote(ORIGIN)
  const target = sha(SYNC_BRANCH)

  if (!isAncestor(BASE_REF, target)) {
    throw new Error(
      `GitHub's ${BASE} moved since the trial (${count(`${target}..${BASE_REF}`)} new commits): run trial and verify again.`
    )
  }

  const stranded = strandedOnMain(target)

  if (stranded) {
    throw new Error(
      `Local ${BASE} has ${stranded} commit(s) the merge doesn't: push them or move them to a branch, then run trial again.`
    )
  }

  writeState('running', { phase: 'apply' })
  // The pre-push guards walk the repo; a second checkout of the tree under .worktrees would be scanned.
  removeWorktree(WT)
  removeWorktree(BASELINE)
  removeWorktree(VISUAL_BASE)

  // Push first: when GitHub refuses, every local ref stays where it was.
  const push = git(['push', ORIGIN, `${target}:refs/heads/${BASE}`], { log: 'push.log', timeoutMs: 20 * 60_000 })

  if (!push.ok) {
    writeState('blocked', { phase: 'push' })
    throw new Error(`git push failed (nothing changed locally):\n${(push.stderr || push.stdout).slice(-2500)}`)
  }

  const before = sha('HEAD')
  const { checkout, current, localMain } = bringLocalRefsAlong(target)
  const after = sha('HEAD')
  const lockChanged = before !== after && git(['diff', '--quiet', before, after, '--', 'pnpm-lock.yaml']).status === 1
  const install = lockChanged ? pnpmInstall(ROOT, 'apply-install.log').ok : 'not needed'

  git(['branch', '-D', SYNC_BRANCH])
  writeState('applied', { behind: count(`${BASE_REF}..${UPSTREAM_REF}`), phase: 'done', reason: null })

  return { base: target, checkout, current, install, localMain, pushed: true }
}

// GitHub has the merge now: move the local `main` onto it (apply checked nothing gets lost) and
// fast-forward the checked-out branch when it has no commits of its own. git refuses, and we
// report, rather than overwrite uncommitted changes or a `main` checked out in another worktree.
function bringLocalRefsAlong(target) {
  const current = git(['symbolic-ref', '--short', '-q', 'HEAD']).stdout.trim()
  const firstLine = res => (res.stderr || res.stdout).trim().split('\n')[0]
  const moved = current === BASE ? git(['reset', '--keep', target]) : git(['branch', '-f', BASE, target])
  const localMain = moved.ok ? 'updated' : `not updated: ${firstLine(moved)}`

  if (!current || current === BASE) {
    return { checkout: current ? localMain : 'unchanged', current, localMain }
  }

  if (!isAncestor('HEAD', target)) {
    const checkout = `not updated: ${current} has commits that aren't in ${BASE}; merge ${BASE} into it when ready`

    return { checkout, current, localMain }
  }

  const ff = git(['merge', '--ff-only', target])

  return { checkout: ff.ok ? 'updated' : `not updated: ${firstLine(ff)}`, current, localMain }
}

function clean() {
  removeWorktree(WT)
  removeWorktree(BASELINE)
  removeWorktree(VISUAL_BASE)
  git(['branch', '-D', SYNC_BRANCH])
  writeState('idle', { phase: null, reason: null })

  return { cleaned: true }
}

const [command = 'status', ...flags] = process.argv.slice(2)
const commands = {
  apply: () => apply({ force: flags.includes('--force') }),
  clean,
  status: () => status({ fetch: flags.includes('--fetch') }),
  trial,
  verify,
  visual
}

if (!commands[command]) {
  console.error(`usage: upstream-sync.mjs <${Object.keys(commands).join('|')}>`)
  process.exit(64)
}

try {
  console.log(JSON.stringify(await commands[command](), null, 2))
} catch (error) {
  if (command !== 'status' && !(error instanceof Refusal)) {
    writeState('blocked', { reason: String(error.message).split('\n')[0] })
  }

  console.error(error.message)
  process.exit(1)
}
