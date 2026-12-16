// Fork-only (FORK.md § Hermes Dev): scripts/fork/dev-app.mjs, the one dev app and its updater.
import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, expect, test } from 'vitest'

import {
  agentPlist,
  bootstrapSource,
  childEnv,
  dependenciesMissing,
  MAC_ELECTRON,
  macRelease,
  verifyMacArchive,
  fastForward,
  mainAppEnv,
  needsRestart,
  openLog,
  pickPreviewPorts,
  prepareLogDirectory,
  resolveStaticPath,
  restartDecision,
  startStaticServer,
  stateAfterExit,
  supervisorJob
} from '../scripts/fork/dev-app.mjs'

const ENV = {
  ...process.env,
  GIT_AUTHOR_EMAIL: 'me@example.com',
  GIT_AUTHOR_NAME: 'Me',
  GIT_COMMITTER_EMAIL: 'me@example.com',
  GIT_COMMITTER_NAME: 'Me',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1'
}

// fastForward shells out to git with the process env.
Object.assign(process.env, ENV)

const dirs = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true })
  }
})

function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-dev-app-'))
  dirs.push(dir)

  return dir
}

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: ENV }).trim()
}

function commit(cwd, file, text) {
  fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true })
  fs.writeFileSync(path.join(cwd, file), text)
  git(cwd, 'add', file)
  git(cwd, 'commit', '-qm', `${file}: ${text}`)

  return git(cwd, 'rev-parse', 'HEAD')
}

// A fork PR merged on GitHub: it lands on origin's main without passing through the checkout.
function mergeOnGitHub(origin, file, text) {
  const clone = fs.mkdtempSync(path.join(path.dirname(origin), 'clone-'))
  git(clone, 'clone', '-q', origin, '.')
  const sha = commit(clone, file, text)
  git(clone, 'push', '-q', 'origin', 'HEAD:main')

  return sha
}

function checkout() {
  const root = tempDir()
  const seed = path.join(root, 'seed')
  fs.mkdirSync(seed)
  git(seed, 'init', '-q', '-b', 'main')
  commit(seed, 'apps/desktop/src/app.tsx', 'v1')

  const origin = path.join(root, 'origin.git')
  const work = path.join(root, 'work')
  git(root, 'clone', '-q', '--bare', seed, origin)
  git(root, 'clone', '-q', origin, work)

  return { origin, work }
}

test('the checkout follows PRs merged on GitHub and reports what changed', () => {
  const { origin, work } = checkout()
  const merged = mergeOnGitHub(origin, 'apps/desktop/electron/main.ts', 'new main process')

  const result = fastForward(work)

  expect(result).toMatchObject({ changed: ['apps/desktop/electron/main.ts'], status: 'updated', to: merged })
  expect(git(work, 'rev-parse', 'HEAD')).toBe(merged)
  expect(fastForward(work)).toMatchObject({ status: 'current' })
})

test('a checkout someone switched to another branch is left where it is', () => {
  const { origin, work } = checkout()
  mergeOnGitHub(origin, 'apps/desktop/src/app.tsx', 'v2')
  git(work, 'checkout', '-q', '-b', 'feat/x')
  const head = git(work, 'rev-parse', 'HEAD')

  expect(fastForward(work)).toMatchObject({ reason: 'checkout is on feat/x, not main', status: 'skipped' })
  expect(git(work, 'rev-parse', 'HEAD')).toBe(head)
})

test('local commits on main are never thrown away to catch up', () => {
  const { origin, work } = checkout()
  mergeOnGitHub(origin, 'apps/desktop/src/app.tsx', 'v2')
  const local = commit(work, 'notes.txt', 'mine')

  expect(fastForward(work)).toMatchObject({ status: 'skipped' })
  expect(git(work, 'rev-parse', 'HEAD')).toBe(local)
})

test('an uncommitted edit to a file the merge touches stays, and the checkout waits', () => {
  const { origin, work } = checkout()
  mergeOnGitHub(origin, 'apps/desktop/src/app.tsx', 'v2')
  const head = git(work, 'rev-parse', 'HEAD')
  fs.writeFileSync(path.join(work, 'apps/desktop/src/app.tsx'), 'half-done edit')

  expect(fastForward(work)).toMatchObject({ status: 'skipped' })
  expect(git(work, 'rev-parse', 'HEAD')).toBe(head)
  expect(fs.readFileSync(path.join(work, 'apps/desktop/src/app.tsx'), 'utf8')).toBe('half-done edit')
})

test('the updater restarts for main-process and built-renderer changes only while nobody is using the window', () => {
  const electron = ['apps/desktop/electron/main.ts']
  const renderer = ['apps/desktop/src/app/chat/sidebar/row.tsx']
  const base = { frontmost: false, pending: false, running: true, runtimeStale: false }

  expect(restartDecision({ ...base, changed: electron })).toBe('restart')
  expect(restartDecision({ ...base, changed: electron, frontmost: true })).toBe('deferred')
  // Default built-renderer mode has no Vite HMR, so renderer edits also restart/defer cleanly.
  expect(restartDecision({ ...base, changed: renderer })).toBe('restart')
  expect(restartDecision({ ...base, changed: renderer, frontmost: true })).toBe('deferred')
  // In explicit --dev (Vite HMR) mode, hot reload already has the renderer change.
  expect(restartDecision({ ...base, builtRenderer: false, changed: renderer })).toBe('none')
  expect(needsRestart(['hermes_cli/web_git.py'])).toBe(false)
  // A restart put off earlier happens once the window is in the background.
  expect(restartDecision({ ...base, changed: [], pending: true })).toBe('restart')
  // A new Electron or icon needs the bundle rebuilt, which only a restart can swap in.
  expect(restartDecision({ ...base, changed: [], runtimeStale: true })).toBe('restart')
  expect(restartDecision({ ...base, changed: ['apps/desktop/assets/icon.icns'] })).toBe('restart')
  // Nothing runs: the next launch starts on the new code anyway.
  expect(restartDecision({ ...base, changed: electron, running: false })).toBe('none')
})

test("a supervisor's exit clears only the app state it still owns", () => {
  const own = { electronPid: 11, head: 'abc', mode: 'prod', pendingRestart: true, supervisorPid: 10 }
  expect(stateAfterExit(own, 10)).toEqual({})
  expect(stateAfterExit({}, 10)).toEqual({})
  // A restart already started the next supervisor: the old one's late shutdown must not wipe the
  // new run's pids, or status/update/restart treat the live window as not running.
  const next = { electronPid: 21, head: 'def', mode: 'prod', supervisorPid: 20 }
  expect(stateAfterExit(next, 10)).toBe(next)
})

test('resolveStaticPath stays inside distDir and blocks path traversal', () => {
  const dist = tempDir()
  expect(resolveStaticPath(dist, '/')).toBe(path.join(dist, 'index.html'))
  expect(resolveStaticPath(dist, '/assets/app.js?v=1')).toBe(path.join(dist, 'assets', 'app.js'))
  expect(resolveStaticPath(dist, '/../../etc/passwd')).toBeNull()
  expect(resolveStaticPath(dist, '/%2e%2e/secret')).toBeNull()
})

test('startStaticServer serves dist assets with immutable caching and 404s missing chunks', async () => {
  const dist = tempDir()
  fs.mkdirSync(path.join(dist, 'assets'), { recursive: true })
  fs.writeFileSync(path.join(dist, 'index.html'), '<!doctype html><html>ok</html>')
  fs.writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log(1)')

  const server = await startStaticServer(dist, 0)
  const { port } = server.address()

  try {
    const idx = await fetch(`http://127.0.0.1:${port}/`)
    expect(idx.status).toBe(200)
    expect(idx.headers.get('cache-control')).toBe('no-cache')
    expect(await idx.text()).toContain('ok')

    const asset = await fetch(`http://127.0.0.1:${port}/assets/app.js`)
    expect(asset.status).toBe(200)
    expect(asset.headers.get('content-type')).toContain('text/javascript')
    expect(asset.headers.get('cache-control')).toContain('immutable')

    const missing = await fetch(`http://127.0.0.1:${port}/assets/missing.js`)
    expect(missing.status).toBe(404)
  } finally {
    await new Promise(resolve => server.close(() => resolve()))
  }
})

test('the app starts from a clean environment, not the session that asked for it', () => {
  const session = {
    ELECTRON_RUN_AS_NODE: '1',
    HERMES_SESSION_KEY: 'secret',
    HOME: '/Users/me',
    PATH: '/agent/only/bin',
    TMPDIR: '/Users/me/.hermes/cache/scratch',
    USER: 'me'
  }

  const env = childEnv(
    { path: '/install/bin', tmpdir: '/var/folders/x/T/' },
    { HERMES_HOME: '/Users/me/.hermes' },
    session
  )

  expect(env).toEqual({
    HERMES_HOME: '/Users/me/.hermes',
    HOME: '/Users/me',
    PATH: '/install/bin',
    TMPDIR: '/var/folders/x/T/',
    USER: 'me'
  })
})

// Runs the bootstrap in a real Node process with Electron's `app` and `spawn` stubbed, the way the
// bundle's Electron would load it, and returns what it did.
function runBootstrap(args) {
  const dir = tempDir()
  const resources = path.join(dir, 'Resources')
  const record = path.join(dir, 'record.jsonl')
  fs.mkdirSync(path.join(resources, 'default_app.asar'), { recursive: true })
  fs.writeFileSync(
    path.join(resources, 'default_app.asar', 'main.js'),
    `require('node:fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify('default app loaded') + '\\n')\n`
  )
  fs.writeFileSync(path.join(dir, 'main.cjs'), bootstrapSource('/launcher/dev-app.mjs'))
  fs.writeFileSync(
    path.join(dir, 'stub.cjs'),
    `const fs = require('node:fs')
const Module = require('node:module')
const childProcess = require('node:child_process')
const note = entry => fs.appendFileSync(${JSON.stringify(record)}, JSON.stringify(entry) + '\\n')
process.resourcesPath = ${JSON.stringify(resources)}
childProcess.spawn = (cmd, args, opts) => {
  note({ args, cmd, runAsNode: opts.env.ELECTRON_RUN_AS_NODE })
  return { unref: () => undefined }
}
const load = Module._load
Module._load = function (request, ...rest) {
  return request === 'electron' ? { app: { quit: () => note('quit') } } : load.call(this, request, ...rest)
}
`
  )

  const res = spawnSync(process.execPath, ['-r', path.join(dir, 'stub.cjs'), path.join(dir, 'main.cjs'), ...args], {
    encoding: 'utf8'
  })

  expect(res.stderr).toBe('')

  return fs.existsSync(record)
    ? fs
        .readFileSync(record, 'utf8')
        .trim()
        .split('\n')
        .map(line => JSON.parse(line))
    : []
}

test('launched with an app folder the bundle is plain Electron; from the Dock it starts the checkout', () => {
  const appDir = tempDir()
  fs.writeFileSync(path.join(appDir, 'package.json'), '{}')

  // `Electron <dir>` hands over to Electron's own default app, which loads <dir>.
  expect(runBootstrap([appDir])).toEqual(['default app loaded'])
  expect(runBootstrap([])).toEqual([
    { args: ['/launcher/dev-app.mjs', 'start'], cmd: process.execPath, runAsNode: '1' },
    'quit'
  ])
})

test.runIf(process.platform === 'darwin')(
  'the updater LaunchAgent is a valid plist that keeps its restarted app alive',
  () => {
    const file = path.join(tempDir(), 'agent.plist')
    fs.writeFileSync(
      file,
      agentPlist({
        executable: '/Applications/Hermes Dev.app/Contents/MacOS/Electron',
        logFile: '/tmp/a&b.log',
        script: '/x/dev-app.mjs'
      })
    )

    expect(spawnSync('plutil', ['-lint', file]).status).toBe(0)
    const parsed = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' }))
    expect(parsed).toMatchObject({
      AbandonProcessGroup: true,
      EnvironmentVariables: { ELECTRON_RUN_AS_NODE: '1' },
      ProcessType: 'Background',
      ProgramArguments: ['/Applications/Hermes Dev.app/Contents/MacOS/Electron', '/x/dev-app.mjs', 'update'],
      StandardOutPath: '/tmp/a&b.log'
    })
  }
)

test('a restart gives the desktop its own interactive lifetime, not the updater’s background limits', () => {
  const options = {
    config: { path: '/install/bin', tmpdir: '/run/tmp' },
    logFile: '/a & b/supervisor.log',
    script: '/a & b/dev-app.mjs'
  }
  const job = supervisorJob(options)

  expect(job).toMatchObject({
    EnvironmentVariables: { ELECTRON_RUN_AS_NODE: '1', PATH: '/install/bin', TMPDIR: '/run/tmp' },
    LaunchOnlyOnce: true,
    ProcessType: 'Interactive',
    ProgramArguments: [process.execPath, options.script, 'supervise'],
    RunAtLoad: true,
    StandardErrorPath: options.logFile,
    StandardOutPath: options.logFile
  })
  expect(job.KeepAlive).not.toBe(true)
  expect(job.StartInterval).toBeUndefined()
  expect(supervisorJob({ ...options, devMode: true }).ProgramArguments).toEqual([...job.ProgramArguments, '--dev'])
})

test('previews take the first port pair nobody holds', () => {
  expect(pickPreviewPorts(new Set())).toEqual({ cdp: 9334, vite: 5175 })
  expect(pickPreviewPorts(new Set([5175, 9335]))).toEqual({ cdp: 9336, vite: 5177 })
})

test('pruned app dependencies count as missing, so start and update reinstall them', () => {
  const root = tempDir()
  const electron = path.join(root, 'apps', 'desktop', 'node_modules', 'electron')

  expect(dependenciesMissing(root)).toBe(true)

  fs.mkdirSync(electron, { recursive: true })
  fs.writeFileSync(path.join(electron, 'package.json'), '{}')

  expect(dependenciesMissing(root)).toBe(false)
})

test('main and preview use the pinned macOS release and reject corrupt archives', () => {
  expect(MAC_ELECTRON).toBe('44.13.0')
  const bad = path.join(tempDir(), 'bad.zip')
  fs.writeFileSync(bad, 'untrusted')
  for (const arch of ['arm64', 'x64']) {
    expect(macRelease(arch).url).toBe(
      `https://github.com/electron/electron/releases/download/v44.13.0/electron-v44.13.0-darwin-${arch}.zip`
    )
    expect(() => verifyMacArchive(bad, arch)).toThrow('checksum mismatch')
  }
  expect(() => macRelease('other')).toThrow('Unsupported')
})

test.skipIf(process.platform === 'win32')('launcher keeps logs private across upgrades and rotation', () => {
  const root = tempDir()
  const dir = path.join(root, 'logs')
  const file = path.join(dir, 'app.log')
  fs.mkdirSync(dir)
  fs.chmodSync(dir, 0o755)
  fs.writeFileSync(file, 'old')
  fs.chmodSync(file, 0o644)
  prepareLogDirectory(dir)
  expect(fs.statSync(dir).mode & 0o777).toBe(0o700)
  fs.closeSync(openLog(file))
  expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  expect(fs.readFileSync(file, 'utf8')).toBe('old')
  fs.closeSync(openLog(file, true))
  expect(fs.statSync(file).size).toBe(0)
  fs.renameSync(file, file + '.1')
  fs.closeSync(openLog(file))
  expect(fs.statSync(file).mode & 0o777).toBe(0o600)
  const link = path.join(dir, 'link')
  fs.symlinkSync(file, link)
  expect(() => openLog(link, true)).toThrow()
})


test('Hermes Dev only enables debugging for an explicit installation opt-in', () => {
  expect(mainAppEnv({}).HERMES_DESKTOP_CDP_PORT).toBe('off')
  expect(mainAppEnv({ enableCdp: 'false' }, { builtRenderer: false }).HERMES_DESKTOP_CDP_PORT).toBe('off')
  expect(mainAppEnv({ enableCdp: true }).HERMES_DESKTOP_CDP_PORT).toBe('9333')
})
