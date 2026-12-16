#!/usr/bin/env node
// Hermes Dev: the fork's one desktop dev app, next to the official "Hermes Agent" (macOS).
//
//   node scripts/fork/dev-app.mjs install [--enable-cdp] [--user-data-from <dir>]   set it up (bundle, updater), then start it
//   node scripts/fork/dev-app.mjs start | stop | restart | status
//   node scripts/fork/dev-app.mjs update        what the updater runs every 5 minutes
//   node scripts/fork/dev-app.mjs preview <worktree> [--minutes N]   hidden live check of another checkout
//   node scripts/fork/dev-app.mjs preview-stop [<worktree> | --all]
//   node scripts/fork/dev-app.mjs uninstall     remove the bundle and the updater (keeps its settings)
//
// `install` writes /Applications/Hermes Dev.app: a renamed copy of the verified Electron release
// carrying the fork icon, so the Dock, ⌘Tab and Spotlight show one "Hermes Dev". Launched with an app
// folder it is plain Electron (how `start` runs the checkout: Vite + the dev main bundle); launched
// from Finder or the Dock it asks this script to start the checkout and steps aside.
//
// The updater (a LaunchAgent) fast-forwards the checkout's `main` to GitHub's `main`, where fork PRs
// merge, reinstalls dependencies when the lockfile moved (or something pruned them), and restarts
// the app for changes hot reload can't apply (main process, preload, dependencies, the icon). It
// never restarts the app while you're using it: with Hermes Dev in front it waits, and the rail's
// "Restart to apply" offers it meanwhile. The app's own Update button runs `update` right away.
//
// Other checkouts (a chat's worktree) get a preview instead of a second app: a runtime with no Dock
// icon whose window never shows, takes clicks or takes focus, still drivable over CDP, and it quits
// by itself after --minutes. State, logs, settings and the preview runtime live in
// ~/Library/Application Support/Hermes Dev. See FORK.md § Hermes Dev.

import { execFileSync, spawn, spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export const APP_NAME = 'Hermes Dev'
export const BUNDLE_ID = 'com.hermes-fork.dev'
export const PREVIEW_NAME = 'Hermes Preview'
export const PREVIEW_ID = 'com.hermes-fork.preview'
export const AGENT_LABEL = `${BUNDLE_ID}.update`
export const TRUNK = 'main'
export const ORIGIN = 'origin'
export const DEV_PORT = 5174
export const CDP_PORT = 9333
const PREVIEW_PORTS = { vite: 5175, cdp: 9334 }
const UPDATE_EVERY_S = 300
const OFFICIAL_PAYLOAD = '/Applications/Hermes Agent.app/Contents/Resources/agent-payload/hermes-agent'
const STAMP = 'hermes-dev-stamp.json'
// Chromium keeps painting a hidden window only with these; a preview is hidden for its whole life.
const NO_BACKGROUNDING = [
  '--disable-renderer-backgrounding',
  '--disable-backgrounding-occluded-windows',
  '--disable-background-timer-throttling'
]

const HOME = path.join(os.homedir(), 'Library', 'Application Support', APP_NAME)
const APP_BUNDLE = path.join('/Applications', `${APP_NAME}.app`)
const PREVIEW_BUNDLE = path.join(HOME, `${PREVIEW_NAME}.app`)
const LAUNCHER = path.join(HOME, 'launcher')
const LOGS = path.join(HOME, 'logs')
const PREVIEWS = path.join(HOME, 'previews')
const CONFIG_FILE = path.join(HOME, 'config.json')
const STATE_FILE = path.join(HOME, 'state.json')
const AGENT_PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${AGENT_LABEL}.plist`)

// ── Pure rules (tests-js/fork-dev-app.test.mjs) ─────────────────────────────────────────────────

const RENDERER_STAMP = '.hermes-dev-renderer-stamp.json'
const RENDERER_SOURCE_PATHS = [
  'apps/desktop/src',
  'apps/desktop/index.html',
  'apps/desktop/public',
  'apps/desktop/vite.config.ts',
  'apps/shared/src'
]

const STATIC_MIME = {
  '.css': 'text/css; charset=utf-8',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
  '.wav': 'audio/wav',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
}

/** Resolve a URL path inside `distDir`, returning null if it escapes the directory. */
export function resolveStaticPath(distDir, urlPath) {
  const clean = decodeURIComponent(String(urlPath || '/').split('?')[0])
  const rel = clean === '/' || clean === '' ? 'index.html' : clean.replace(/^\/+/, '')
  const root = path.resolve(distDir)
  const full = path.resolve(root, rel)

  if (full !== root && !full.startsWith(root + path.sep)) {
    return null
  }

  return full
}

/** Checkout changes a running window can't pick up live. In default prod-built mode (no Vite HMR),
 *  renderer and shared source edits also require a rebuild + restart. */
export function needsRestart(changedFiles, { builtRenderer = true } = {}) {
  return changedFiles.some(
    file =>
      file.startsWith('apps/desktop/electron/') ||
      file.startsWith('apps/shared/') ||
      file.startsWith('apps/desktop/assets/icon') ||
      file.startsWith('apps/desktop/vite.config') ||
      file === 'apps/desktop/package.json' ||
      file === 'apps/desktop/product-identity.cjs' ||
      file === 'apps/desktop/tsconfig.electron.json' ||
      file === 'apps/desktop/scripts/bundle-electron-main.mjs' ||
      file === 'pnpm-lock.yaml' ||
      (builtRenderer &&
        (file.startsWith('apps/desktop/src/') ||
          file.startsWith('apps/desktop/public/') ||
          file === 'apps/desktop/index.html'))
  )
}

/**
 * What the updater does with a running app after a fetch. `restart` only when nothing waits on the
 * user: a window in front is someone working in it, so it stays `deferred` until a later run.
 */
export function restartDecision({ changed, pending, running, runtimeStale, frontmost, builtRenderer = true }) {
  if (!running) {
    return 'none'
  }

  if (!pending && !runtimeStale && !needsRestart(changed, { builtRenderer })) {
    return 'none'
  }

  return frontmost ? 'deferred' : 'restart'
}

/**
 * The app state a supervisor leaves behind when its window exits. Its shutdown can finish after a
 * restart already started the next supervisor (closing the static server waits for the old
 * window's connections), so it clears only the state it still owns: wiping a newer run's pids
 * makes every later status, update and restart think nothing runs.
 */
export function stateAfterExit(state, supervisorPid) {
  return state.supervisorPid === undefined || state.supervisorPid === supervisorPid ? {} : state
}

/** The bundle's entry: plain Electron with an app folder, otherwise "start the checkout and step aside". */
export function bootstrapSource(launcherScript) {
  return `// ${APP_NAME} bootstrap, written by scripts/fork/dev-app.mjs install. Do not edit: install rewrites it.
// With an app folder (\`Electron <dir>\`, how dev-app.mjs runs the checkout) this is plain Electron.
// Launched from Finder or the Dock it asks dev-app.mjs to start the checkout, then quits.
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { app } = require('electron')

const isAppDir = arg => !arg.startsWith('-') && fs.existsSync(path.join(path.resolve(arg), 'package.json'))

if (process.argv.slice(1).some(isAppDir)) {
  import(pathToFileURL(path.join(process.resourcesPath, 'default_app.asar', 'main.js')).href)
} else {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
  spawn(process.execPath, [${JSON.stringify(launcherScript)}, 'start'], { detached: true, env, stdio: 'ignore' }).unref()
  app.quit()
}
`
}

/** Info.plist edits that make a stock Electron.app read as its own app. */
export function plistEdits({ name, id, uiElement }) {
  return [
    ['CFBundleName', '-string', name],
    ['CFBundleDisplayName', '-string', name],
    ['CFBundleIdentifier', '-string', id],
    ['LSUIElement', '-bool', uiElement ? 'YES' : 'NO']
  ]
}

export function agentPlist({ executable, script, logFile, every = UPDATE_EVERY_S }) {
  const esc = value => String(value).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array><string>${esc(executable)}</string><string>${esc(script)}</string><string>update</string></array>
  <key>EnvironmentVariables</key>
  <dict><key>ELECTRON_RUN_AS_NODE</key><string>1</string></dict>
  <key>StartInterval</key><integer>${every}</integer>
  <key>RunAtLoad</key><true/>
  <key>AbandonProcessGroup</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${esc(logFile)}</string>
  <key>StandardErrorPath</key><string>${esc(logFile)}</string>
</dict>
</plist>
`
}

/** First vite/CDP port pair at or above the preview base where neither port is taken. */
export function pickPreviewPorts(taken, base = PREVIEW_PORTS) {
  for (let offset = 0; offset < 50; offset += 1) {
    const vite = base.vite + offset
    const cdp = base.cdp + offset

    if (!taken.has(vite) && !taken.has(cdp)) {
      return { cdp, vite }
    }
  }

  throw new Error('No free preview ports')
}

// ── git ──────────────────────────────────────────────────────────────────────────────────────

function git(root, args) {
  const res = spawnSync('git', args, { cwd: root, encoding: 'utf8', timeout: 5 * 60_000 })

  return { ok: res.status === 0, out: (res.stdout ?? '').trim(), err: (res.stderr ?? '').trim() }
}

/**
 * Fast-forward the checkout to GitHub's trunk. Only `main` with no commits of its own moves, and git
 * itself refuses to overwrite uncommitted edits, so nobody's work is touched.
 */
export function fastForward(root, { fetch = true } = {}) {
  const target = `${ORIGIN}/${TRUNK}`

  if (fetch) {
    const fetched = git(root, ['fetch', '--quiet', ORIGIN, TRUNK])

    if (!fetched.ok) {
      return { changed: [], reason: `fetch failed: ${fetched.err.split('\n')[0]}`, status: 'skipped' }
    }
  }

  const branch = git(root, ['symbolic-ref', '--short', '-q', 'HEAD']).out

  if (branch !== TRUNK) {
    return { changed: [], reason: `checkout is on ${branch || 'a detached HEAD'}, not ${TRUNK}`, status: 'skipped' }
  }

  const head = git(root, ['rev-parse', 'HEAD']).out
  const to = git(root, ['rev-parse', target]).out

  if (head === to) {
    return { changed: [], status: 'current' }
  }

  if (!git(root, ['merge-base', '--is-ancestor', 'HEAD', target]).ok) {
    return { changed: [], reason: `${TRUNK} has commits that aren't on ${target}`, status: 'skipped' }
  }

  const merged = git(root, ['merge', '--ff-only', '--quiet', target])

  if (!merged.ok) {
    return { changed: [], reason: merged.err.split('\n')[0] || 'git merge --ff-only failed', status: 'skipped' }
  }

  const changed = git(root, ['diff', '--name-only', head, to]).out.split('\n').filter(Boolean)

  return { changed, from: head, status: 'updated', to }
}

// ── Files and processes ──────────────────────────────────────────────────────────────────────

const readJson = (file, fallback) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

const writeJson = (file, value) => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

const alive = pid => {
  if (!pid) {
    return false
  }

  try {
    process.kill(pid, 0)

    return true
  } catch {
    return false
  }
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const sha256 = file => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')

// launchd also writes here, so protect the directory even for existing installs.
export function prepareLogDirectory(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const fd = fs.openSync(dir, fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  try {
    fs.fchmodSync(fd, 0o700)
  } finally {
    fs.closeSync(fd)
  }
}

export function openLog(file, truncate = false) {
  const { O_WRONLY, O_CREAT, O_APPEND, O_NOFOLLOW } = fs.constants
  const fd = fs.openSync(file, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, 0o600)
  try {
    fs.fchmodSync(fd, 0o600)
    if (truncate) fs.ftruncateSync(fd)
    return fd
  } catch (error) {
    fs.closeSync(fd)
    throw error
  }
}

function log(name, line) {
  const file = path.join(LOGS, name)

  if (fs.existsSync(file) && fs.statSync(file).size > 1024 * 1024) {
    fs.renameSync(file, `${file}.1`)
  }

  const fd = openLog(file)
  try {
    fs.appendFileSync(fd, `${new Date().toISOString()} ${line}\n`)
  } finally {
    fs.closeSync(fd)
  }
}

function portOpen(port) {
  return new Promise(resolve => {
    const socket = net.connect({ host: '127.0.0.1', port })
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    socket.once('error', () => resolve(false))
  })
}

async function waitFor(check, timeoutMs, what) {
  const until = Date.now() + timeoutMs

  while (Date.now() < until) {
    if (await check()) {
      return
    }

    await sleep(250)
  }

  throw new Error(`Timed out waiting for ${what}`)
}

async function stopPid(pid, timeoutMs = 25_000) {
  if (!alive(pid)) {
    return
  }

  process.kill(pid, 'SIGTERM')

  try {
    await waitFor(() => !alive(pid), timeoutMs, `pid ${pid} to exit`)
  } catch {
    process.kill(pid, 'SIGKILL')
  }
}

const stopGroup = pid => {
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    // Already gone.
  }
}

// ── Config ───────────────────────────────────────────────────────────────────────────────────

function loadConfig() {
  const config = readJson(CONFIG_FILE, null)

  if (!config) {
    throw new Error(`${APP_NAME} isn't installed: run node scripts/fork/dev-app.mjs install from the checkout`)
  }

  return config
}

/**
 * The environment a Finder launch would get, plus the install-time PATH (node, pnpm). Nothing from
 * the shell or agent session that ran the command leaks in (its TMPDIR, HERMES_* or ELECTRON_* vars).
 */
export function childEnv(config, extra, from = process.env) {
  const env = { PATH: config.path, TMPDIR: config.tmpdir }

  for (const key of ['HOME', 'LANG', 'LOGNAME', 'SHELL', 'USER']) {
    if (from[key]) {
      env[key] = from[key]
    }
  }

  return { ...env, ...extra }
}

function runStep(config, cwd, cmd, args, logName, extraEnv = {}) {
  const out = openLog(path.join(LOGS, logName))
  const res = spawnSync(cmd, args, { cwd, env: childEnv(config, extraEnv), stdio: ['ignore', out, out] })
  fs.closeSync(out)

  if (res.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed (see ${path.join(LOGS, logName)})`)
  }
}

/** True when the app's dependencies are gone: a `hermes update` run on the checkout (or any filtered
 *  `pnpm install`) prunes apps/desktop/node_modules, and without it the app can't build or start. */
export function dependenciesMissing(root) {
  return !fs.existsSync(path.join(root, 'apps', 'desktop', 'node_modules', 'electron', 'package.json'))
}

/** Fingerprint of renderer inputs so relaunches skip `vite build` when dist/ is already current. */
function rendererFingerprint(root) {
  const head = git(root, ['rev-parse', 'HEAD']).out
  const statusRes = git(root, ['status', '--porcelain', '--', ...RENDERER_SOURCE_PATHS])
  const dirtyLines = statusRes.out ? statusRes.out.split('\n').filter(Boolean) : []
  const hash = crypto.createHash('sha256').update(head).update('\0')

  for (const line of dirtyLines) {
    const rel = line.slice(3).trim()
    hash.update(line).update('\0')

    try {
      const st = fs.statSync(path.join(root, rel))
      hash.update(`${st.size}:${st.mtimeMs}`).update('\0')
    } catch {
      hash.update('missing\0')
    }
  }

  return hash.digest('hex').slice(0, 16)
}

/** Build the minified production renderer into dist/ unless the current dist/ matches HEAD+dirty state. */
function buildRenderer(config, root, desktop, logName) {
  const distDir = path.join(desktop, 'dist')
  const stampFile = path.join(distDir, RENDERER_STAMP)
  const want = { fingerprint: rendererFingerprint(root), forkDev: '1' }
  const have = readJson(stampFile, null)

  if (
    have &&
    have.fingerprint === want.fingerprint &&
    have.forkDev === want.forkDev &&
    fs.existsSync(path.join(distDir, 'index.html'))
  ) {
    log(logName, `renderer build up-to-date (${want.fingerprint})`)

    return
  }

  log(logName, `building production renderer (${want.fingerprint})...`)
  runStep(config, desktop, 'pnpm', ['exec', 'vite', 'build'], logName, { VITE_HERMES_FORK_DEV: '1' })
  writeJson(stampFile, want)
}

/** Lightweight in-process static server for apps/desktop/dist on 127.0.0.1:<port>.
 *  Preserves the exact http://127.0.0.1:5174 origin (localStorage, gateway CORS) without Vite dev overhead. */
export function startStaticServer(distDir, port) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      let target = resolveStaticPath(distDir, req.url)

      if (!target) {
        res.writeHead(403)
        res.end('Forbidden')

        return
      }

      if (!fs.existsSync(target) || fs.statSync(target).isDirectory()) {
        // Navigation fallback only for extensionless paths; missing asset chunks must 404 cleanly.
        if (!path.extname(target)) {
          target = path.join(distDir, 'index.html')
        } else {
          res.writeHead(404)
          res.end('Not found')

          return
        }
      }

      const ext = path.extname(target).toLowerCase()
      const contentType = STATIC_MIME[ext] || 'application/octet-stream'
      const rel = path.relative(distDir, target)
      const cache = rel.startsWith(`assets${path.sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache'

      fs.readFile(target, (err, buf) => {
        if (err) {
          res.writeHead(404)
          res.end('Not found')

          return
        }

        res.writeHead(200, { 'Cache-Control': cache, 'Content-Type': contentType })
        res.end(buf)
      })
    })

    server.once('error', reject)
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

/** The checkout's electron build steps, as `pnpm run dev:electron` runs them before launching. */
function buildMain(config, desktop, logName) {
  runStep(config, desktop, 'node', ['scripts/dev-get-windows.mjs'], logName)
  runStep(config, desktop, 'pnpm', ['exec', 'tsc', '--build', 'tsconfig.electron.json'], logName)
  runStep(config, desktop, 'node', ['scripts/bundle-electron-main.mjs', '--dev'], logName)
}

// ── Bundles ──────────────────────────────────────────────────────────────────────────────────

// The npm development package supplies compile-time types only. Use the
// official macOS release for both launchers, even when npm publication lags.
export const MAC_ELECTRON = '44.13.0'
const MAC_SHA256 = new Map([
  ['arm64', 'f9c04f3a06421af191ad8ea7ce4b98090e09b7bcf9b44fc4c85a99bc798b4906'],
  ['x64', '714674f3d36700c8b8bfe0760fbdd770b500e88e9ded558fdca92bb884b4049f']
])

export function macRelease(arch) {
  const digest = MAC_SHA256.get(arch)
  if (!digest) throw new Error('Unsupported Electron architecture')
  const name = `electron-v${MAC_ELECTRON}-darwin-${arch}.zip`
  return { digest, url: `https://github.com/electron/electron/releases/download/v${MAC_ELECTRON}/${name}` }
}

export function verifyMacArchive(file, arch) {
  if (sha256(file) !== macRelease(arch).digest) throw new Error('Electron archive checksum mismatch')
}

function stageMacRelease(building) {
  const arch = process.arch
  const { url } = macRelease(arch)
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-verified-electron-'))
  try {
    const file = path.join(temp, 'release.zip')
    const dist = path.join(temp, 'dist')
    execFileSync('/usr/bin/curl', ['-qfsSL', '--proto', '=https', '--max-time', '600', '-o', file, url])
    verifyMacArchive(file, arch)
    execFileSync('/usr/bin/ditto', ['-x', '-k', file, dist])
    if (fs.readFileSync(path.join(dist, 'version'), 'utf8').trim() !== MAC_ELECTRON) {
      throw new Error('Unexpected Electron runtime version')
    }
    execFileSync('/usr/bin/ditto', [path.join(dist, 'Electron.app'), building])
  } finally {
    fs.rmSync(temp, { recursive: true, force: true })
  }
}

// Re-signing gives the bundle a new identity to the keychain, so rebuild only when what it carries changed.
function wantedStamp(root) {
  return {
    bootstrap: crypto
      .createHash('sha256')
      .update(bootstrapSource(path.join(LAUNCHER, 'dev-app.mjs')))
      .digest('hex')
      .slice(0, 12),
    electron: MAC_ELECTRON,
    runtimeDigest: macRelease(process.arch).digest,
    icon: sha256(path.join(root, 'apps', 'desktop', 'assets', 'icon.icns')).slice(0, 12)
  }
}

function bundleStale(root, bundle) {
  const have = readJson(path.join(bundle, 'Contents', 'Resources', STAMP), null)
  const want = wantedStamp(root)

  return !have || have.electron !== want.electron || have.runtimeDigest !== want.runtimeDigest || have.icon !== want.icon || have.bootstrap !== want.bootstrap
}

/** Stage a verified Electron.app, rename it, give it the fork icon, re-sign, swap it in. */
function buildBundle(root, { bundle, name, id, uiElement, bootstrap }) {
  const building = `${bundle}.building`
  fs.rmSync(building, { force: true, recursive: true })
  stageMacRelease(building)

  const plist = path.join(building, 'Contents', 'Info.plist')

  for (const [key, type, value] of plistEdits({ id, name, uiElement })) {
    execFileSync('plutil', ['-replace', key, type, value, plist])
  }

  const resources = path.join(building, 'Contents', 'Resources')
  fs.copyFileSync(path.join(root, 'apps', 'desktop', 'assets', 'icon.icns'), path.join(resources, 'electron.icns'))

  if (bootstrap) {
    fs.mkdirSync(path.join(resources, 'app'), { recursive: true })
    writeJson(path.join(resources, 'app', 'package.json'), { main: 'main.cjs', name: 'hermes-dev-bootstrap' })
    fs.writeFileSync(path.join(resources, 'app', 'main.cjs'), bootstrap)
  }

  writeJson(path.join(resources, STAMP), wantedStamp(root))
  execFileSync('codesign', ['--force', '--sign', '-', building], { stdio: 'ignore' })

  const old = `${bundle}.old`
  fs.rmSync(old, { force: true, recursive: true })

  if (fs.existsSync(bundle)) {
    fs.renameSync(bundle, old)
  }

  fs.renameSync(building, bundle)
  fs.rmSync(old, { force: true, recursive: true })
  spawnSync(
    '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister',
    ['-f', bundle]
  )
}

const BUNDLES = {
  app: () => ({
    bootstrap: bootstrapSource(path.join(LAUNCHER, 'dev-app.mjs')),
    bundle: APP_BUNDLE,
    id: BUNDLE_ID,
    name: APP_NAME,
    uiElement: false
  }),
  preview: () => ({ bundle: PREVIEW_BUNDLE, id: PREVIEW_ID, name: PREVIEW_NAME, uiElement: true })
}

/** Rebuild a bundle that's out of date. Callers make sure nothing is running from it. */
function ensureBundle(root, kind) {
  const spec = BUNDLES[kind]()

  if (bundleStale(root, spec.bundle)) {
    buildBundle(root, spec)
  }
}

/** The bundle and the updater run this file from outside the checkout, so a branch switch can't pull it away. */
function refreshLauncher(root) {
  const copied = []

  for (const file of ['dev-app.mjs', 'dev-app-preview.cjs']) {
    const from = path.join(root, 'scripts', 'fork', file)
    const to = path.join(LAUNCHER, file)

    if (fs.existsSync(from) && (!fs.existsSync(to) || sha256(from) !== sha256(to))) {
      fs.mkdirSync(LAUNCHER, { recursive: true })
      fs.copyFileSync(from, to)
      copied.push(file)
    }
  }

  return copied
}

// ── The app ──────────────────────────────────────────────────────────────────────────────────

const appState = () => readJson(STATE_FILE, {})
const running = () => alive(appState().electronPid)

function frontmost() {
  const res = spawnSync('/bin/sh', ['-c', 'lsappinfo info -only bundleid "$(lsappinfo front)"'], { encoding: 'utf8' })

  return (res.stdout ?? '').includes(`"${BUNDLE_ID}"`)
}

function notify(message) {
  spawnSync('osascript', [
    '-e',
    `display notification ${JSON.stringify(message)} with title ${JSON.stringify(APP_NAME)}`
  ])
}

function appEnv(config, { builtRenderer = false, cdp, userData, vite }) {
  return childEnv(config, {
    ...(builtRenderer ? { HERMES_DESKTOP_BUILT_RENDERER: '1' } : {}),
    ...(process.env.HERMES_PREVIEW_KEEP_VSYNC === '1' ? { HERMES_PREVIEW_KEEP_VSYNC: '1' } : {}),
    HERMES_DESKTOP_CDP_PORT: String(cdp),
    HERMES_DESKTOP_DEV_SERVER: `http://127.0.0.1:${vite}`,
    HERMES_DESKTOP_HERMES_ROOT: config.hermesRoot,
    HERMES_DESKTOP_USER_DATA_DIR: userData,
    // Without it the app keeps a separate Hermes home inside userData; this one shares the official
    // app's home, so its chats, profiles and gateway are the real ones.
    HERMES_HOME: config.hermesHome,
    XCURSOR_SIZE: '24'
  })
}

export const mainAppEnv = (config, { builtRenderer = true } = {}) =>
  appEnv(config, {
    builtRenderer,
    cdp: config.enableCdp === true ? CDP_PORT : 'off',
    userData: path.join(HOME, 'userData'),
    vite: DEV_PORT
  })

/** A detached child still inherits the caller's QoS ceiling. In particular a Background updater
 *  clamps Electron, its renderer and GPU even when the window is frontmost. Give the supervisor
 *  a fresh launchd job, separate from the periodic updater and gone when the app quits. */
export function supervisorJob({ config, devMode, logFile, script }) {
  return {
    EnvironmentVariables: childEnv(config, { ELECTRON_RUN_AS_NODE: '1' }),
    Label: `${BUNDLE_ID}.supervisor`,
    LaunchOnlyOnce: true,
    ProcessType: 'Interactive',
    ProgramArguments: [process.execPath, script, 'supervise', ...(devMode ? ['--dev'] : [])],
    RunAtLoad: true,
    StandardErrorPath: logFile,
    StandardOutPath: logFile
  }
}

async function launchSupervisor(job) {
  const domain = `gui/${process.getuid()}`
  const service = `${domain}/${job.Label}`
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-dev-'))
  const plist = path.join(dir, 'supervisor.plist')

  try {
    execFileSync('/usr/bin/plutil', ['-convert', 'xml1', '-o', plist, '-'], { input: JSON.stringify(job) })
    execFileSync('/bin/launchctl', ['bootstrap', domain, plist])
  } finally {
    fs.rmSync(dir, { force: true, recursive: true })
  }

  // kill(pid, 0) can return EPERM until launchd finishes spawning. A LaunchOnlyOnce job
  // remains registered throughout startup and disappears on exit, including a failed build.
  const exited = () => spawnSync('/bin/launchctl', ['print', service], { stdio: 'ignore' }).status !== 0
  await waitFor(() => running() || exited(), 5 * 60_000, `${APP_NAME} to start`)

  if (!running()) {
    throw new Error(`${APP_NAME} didn't start: see ${job.StandardErrorPath}`)
  }
}

async function start(args = []) {
  const config = loadConfig()
  const devMode = args.includes('--dev')

  // Bring the running window forward the way any second launch does: the app's single-instance
  // lock hands it to the first instance, which focuses itself. (No `open`: if Launch Services ever
  // missed the running instance, that would launch the bootstrap, which calls start again.)
  if (running()) {
    spawnSync(path.join(APP_BUNDLE, 'Contents', 'MacOS', 'Electron'), ['.'], {
      cwd: path.join(config.root, 'apps', 'desktop'),
      env: mainAppEnv(config, { builtRenderer: !devMode }),
      stdio: 'ignore',
      timeout: 30_000
    })

    return { started: false, status: 'already running' }
  }

  if (dependenciesMissing(config.root)) {
    runStep(config, config.root, 'pnpm', ['install', '--frozen-lockfile'], 'app.log')
  }

  ensureBundle(config.root, 'app')

  const logFile = path.join(LOGS, 'supervisor.log')
  fs.closeSync(openLog(logFile, true))
  await launchSupervisor(supervisorJob({ config, devMode, logFile, script: fileURLToPath(import.meta.url) }))

  return { mode: devMode ? 'dev' : 'prod', started: true, status: 'running' }
}

/**
 * Owns one run of a checkout: its renderer server (built static dist/ by default, or Vite HMR
 * under --dev), the main-process build and the window. Everything shuts down with the window, and
 * a failed start takes down what it already started.
 */
async function superviseRun({ config, desktop, devMode = false, executable, args, env, ports, onState, onExit, logName, root }) {
  let vite = null
  let staticServer = null
  let electron = null
  const mode = devMode ? 'dev' : 'prod'

  const shutdown = async () => {
    if (electron && alive(electron.pid)) {
      await stopPid(electron.pid)
    }

    if (vite) {
      stopGroup(vite.pid)
    }

    if (staticServer) {
      await new Promise(resolve => staticServer.close(() => resolve()))
    }

    onExit()
    process.exit(0)
  }

  process.on('SIGTERM', shutdown)
  process.on('SIGINT', shutdown)

  if (await portOpen(ports.vite)) {
    throw new Error(`Port ${ports.vite} is taken: stop the other dev server first (lsof -nP -iTCP:${ports.vite})`)
  }

  try {
    if (devMode) {
      const viteLog = openLog(path.join(LOGS, logName))
      vite = spawn('pnpm', ['exec', 'vite', '--host', '127.0.0.1', '--port', String(ports.vite), '--strictPort'], {
        cwd: desktop,
        detached: true,
        env: childEnv(config, {}),
        stdio: ['ignore', viteLog, viteLog]
      })
      onState({ mode, supervisorPid: process.pid, vitePid: vite.pid })
      await waitFor(() => portOpen(ports.vite), 120_000, 'the Vite dev server')
      buildMain(config, desktop, logName)
    } else {
      onState({ mode, supervisorPid: process.pid })
      buildRenderer(config, root, desktop, logName)
      buildMain(config, desktop, logName)
      staticServer = await startStaticServer(path.join(desktop, 'dist'), ports.vite)
    }

    const electronLog = openLog(path.join(LOGS, logName))
    electron = spawn(executable, args, { cwd: desktop, env, stdio: ['ignore', electronLog, electronLog] })
    onState({ electronPid: electron.pid, mode, supervisorPid: process.pid, ...(vite ? { vitePid: vite.pid } : {}) })
    electron.on('exit', () => {
      electron = null
      void shutdown()
    })
  } catch (error) {
    log(logName, `start failed: ${error.message}`)
    await shutdown()
  }
}

async function supervise(args = []) {
  const config = loadConfig()
  const devMode = args.includes('--dev')
  const head = git(config.root, ['rev-parse', 'HEAD']).out
  fs.closeSync(openLog(path.join(LOGS, 'app.log'), true))

  await superviseRun({
    args: ['.'],
    config,
    desktop: path.join(config.root, 'apps', 'desktop'),
    devMode,
    env: mainAppEnv(config, { builtRenderer: !devMode }),
    executable: path.join(APP_BUNDLE, 'Contents', 'MacOS', 'Electron'),
    logName: 'app.log',
    onExit: () => writeJson(STATE_FILE, stateAfterExit(appState(), process.pid)),
    onState: pids => writeJson(STATE_FILE, { ...pids, head, startedAt: new Date().toISOString() }),
    ports: { vite: DEV_PORT },
    root: config.root
  })
}

async function stop() {
  const state = appState()
  await stopPid(state.supervisorPid)
  await stopPid(state.electronPid)

  if (state.vitePid) {
    stopGroup(state.vitePid)
  }

  writeJson(STATE_FILE, {})

  return { status: 'stopped' }
}

async function restart(args = []) {
  await stop()

  return start(args)
}

/** One updater run (the LaunchAgent's job). */
async function update() {
  const lock = path.join(HOME, 'update.lock')

  if (alive(Number(readJson(lock, {}).pid))) {
    return { status: 'another update is running' }
  }

  writeJson(lock, { pid: process.pid })

  try {
    const config = loadConfig()
    const ff = fastForward(config.root)
    const copied = refreshLauncher(config.root)

    if (ff.changed.includes('pnpm-lock.yaml') || dependenciesMissing(config.root)) {
      runStep(config, config.root, 'pnpm', ['install', '--frozen-lockfile'], 'update.log')
    }

    const state = appState()
    const runtimeStale = bundleStale(config.root, APP_BUNDLE)
    const isRunning = running()
    const builtRenderer = state.mode !== 'dev'
    const decision = restartDecision({
      builtRenderer,
      changed: ff.changed,
      frontmost: isRunning && frontmost(),
      pending: Boolean(state.pendingRestart),
      running: isRunning,
      runtimeStale
    })

    if (!isRunning) {
      ensureBundle(config.root, 'app')
    }

    if (decision === 'deferred') {
      writeJson(STATE_FILE, { ...state, pendingRestart: true })
    }

    if (decision === 'restart') {
      await restart(builtRenderer ? [] : ['--dev'])
      notify(`Restarted on ${git(config.root, ['log', '-1', '--format=%h %s']).out}`)
    }

    const summary = { ...ff, changed: ff.changed.length, copied, decision }
    log('update.log', JSON.stringify(summary))

    return summary
  } finally {
    fs.rmSync(lock, { force: true })
  }
}

async function install(args) {
  const flag = name => (args.includes(name) ? args[args.indexOf(name) + 1] : null)
  const root = path.resolve(flag('--root') || readJson(CONFIG_FILE, {}).root || path.join(HERE, '..', '..'))
  const config = {
    enableCdp: args.includes('--enable-cdp'),
    hermesRoot: process.env.HERMES_DESKTOP_HERMES_ROOT || OFFICIAL_PAYLOAD,
    hermesHome: process.env.HERMES_HOME || path.join(os.homedir(), '.hermes'),
    path: process.env.PATH,
    root,
    tmpdir: execFileSync('getconf', ['DARWIN_USER_TEMP_DIR'], { encoding: 'utf8' }).trim()
  }

  writeJson(CONFIG_FILE, config)
  await stop()

  const userData = path.join(HOME, 'userData')

  if (flag('--user-data-from') && !fs.existsSync(userData)) {
    execFileSync('ditto', [flag('--user-data-from'), userData])
  }

  fs.mkdirSync(LAUNCHER, { recursive: true })

  for (const file of ['dev-app.mjs', 'dev-app-preview.cjs']) {
    fs.copyFileSync(path.join(HERE, file), path.join(LAUNCHER, file))
  }

  ensureBundle(config.root, 'app')

  if (listPreviews().length === 0) {
    ensureBundle(config.root, 'preview')
  }

  fs.mkdirSync(path.dirname(AGENT_PLIST), { recursive: true })
  fs.writeFileSync(
    AGENT_PLIST,
    agentPlist({
      executable: path.join(APP_BUNDLE, 'Contents', 'MacOS', 'Electron'),
      logFile: path.join(LOGS, 'agent.log'),
      script: path.join(LAUNCHER, 'dev-app.mjs')
    })
  )

  const domain = `gui/${process.getuid()}`
  spawnSync('launchctl', ['bootout', `${domain}/${AGENT_LABEL}`])
  execFileSync('launchctl', ['bootstrap', domain, AGENT_PLIST])

  return { ...(await start()), bundle: APP_BUNDLE, config }
}

async function uninstall() {
  await stop()
  await stopPreviews('--all')
  spawnSync('launchctl', ['bootout', `gui/${process.getuid()}/${AGENT_LABEL}`])
  fs.rmSync(AGENT_PLIST, { force: true })
  fs.rmSync(APP_BUNDLE, { force: true, recursive: true })
  fs.rmSync(PREVIEW_BUNDLE, { force: true, recursive: true })

  return { kept: path.join(HOME, 'userData'), status: 'uninstalled' }
}

function status() {
  const config = readJson(CONFIG_FILE, null)
  const state = appState()

  return {
    bundle: fs.existsSync(APP_BUNDLE) ? APP_BUNDLE : null,
    checkout: config && {
      branch: git(config.root, ['symbolic-ref', '--short', '-q', 'HEAD']).out || null,
      behind: Number(git(config.root, ['rev-list', '--count', `HEAD..${ORIGIN}/${TRUNK}`]).out) || 0,
      head: git(config.root, ['log', '-1', '--format=%h %s']).out,
      root: config.root
    },
    installed: Boolean(config),
    lastUpdate: fs.existsSync(path.join(LOGS, 'update.log'))
      ? fs.readFileSync(path.join(LOGS, 'update.log'), 'utf8').trim().split('\n').at(-1)
      : null,
    mode: state.mode ?? null,
    pendingRestart: Boolean(state.pendingRestart),
    previews: listPreviews(),
    running: running(),
    runningHead: state.head ?? null,
    updater: fs.existsSync(AGENT_PLIST)
  }
}

// ── Previews ─────────────────────────────────────────────────────────────────────────────────

const previewFile = name => path.join(PREVIEWS, `${name}.json`)

function listPreviews() {
  if (!fs.existsSync(PREVIEWS)) {
    return []
  }

  return fs
    .readdirSync(PREVIEWS)
    .filter(file => file.endsWith('.json'))
    .map(file => readJson(path.join(PREVIEWS, file), {}))
    .filter(preview => alive(preview.supervisorPid))
}

function worktreeRoot(dir) {
  const res = git(path.resolve(dir), ['rev-parse', '--show-toplevel'])

  if (!res.ok) {
    throw new Error(`${dir} is not a git checkout`)
  }

  return res.out
}

async function preview(args) {
  const config = loadConfig()
  const positional = args.filter(a => !a.startsWith('-'))
  const minutesIdx = args.indexOf('--minutes')
  const minutes = minutesIdx >= 0 ? Number(args[minutesIdx + 1]) || 20 : 20
  const devMode = args.includes('--dev')
  const rootArg = positional.find(a => a !== String(minutes)) ?? '.'
  const root = worktreeRoot(rootArg)
  const name = path.basename(root)
  const existing = readJson(previewFile(name), {})

  if (alive(existing.supervisorPid)) {
    return existing
  }

  if (!fs.existsSync(path.join(root, 'apps', 'desktop', 'node_modules'))) {
    throw new Error(`${root} has no apps/desktop/node_modules: install or link them first`)
  }

  if (listPreviews().length === 0) {
    ensureBundle(config.root, 'preview')
  }

  const taken = new Set()

  for (let port = PREVIEW_PORTS.vite; port < PREVIEW_PORTS.vite + 50; port += 1) {
    if (await portOpen(port)) {
      taken.add(port)
    }
  }

  for (let port = PREVIEW_PORTS.cdp; port < PREVIEW_PORTS.cdp + 50; port += 1) {
    if (await portOpen(port)) {
      taken.add(port)
    }
  }

  const ports = pickPreviewPorts(taken)
  const plan = {
    devMode,
    expiresAt: new Date(Date.now() + minutes * 60_000).toISOString(),
    mode: devMode ? 'dev' : 'prod',
    name,
    root,
    ...ports
  }
  fs.mkdirSync(PREVIEWS, { recursive: true })
  const out = openLog(path.join(LOGS, `preview-${name}.log`), true)
  // detached-spawn: ok — the preview outlives the command that asked for it, until its own deadline
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'supervise-preview', JSON.stringify(plan)], {
    detached: true,
    env: {
      ...childEnv(config, {}),
      ...(process.env.HERMES_PREVIEW_KEEP_VSYNC === '1' ? { HERMES_PREVIEW_KEEP_VSYNC: '1' } : {}),
      ELECTRON_RUN_AS_NODE: '1'
    },
    stdio: ['ignore', out, out]
  })

  child.unref()
  fs.closeSync(out)
  await waitFor(async () => (await portOpen(ports.cdp)) || !alive(child.pid), 5 * 60_000, 'the preview window')

  if (!alive(child.pid)) {
    throw new Error(`Preview didn't start: see ${path.join(LOGS, `preview-${name}.log`)}`)
  }

  return readJson(previewFile(name), plan)
}

async function supervisePreview(planJson) {
  const config = loadConfig()
  const plan = JSON.parse(planJson)
  const devMode = Boolean(plan.devMode)
  const userData = path.join(PREVIEWS, `${plan.name}-userData`)
  const save = extra => writeJson(previewFile(plan.name), { ...plan, ...extra })

  const run = superviseRun({
    args: ['-r', path.join(HERE, 'dev-app-preview.cjs'), '.', ...NO_BACKGROUNDING],
    config,
    desktop: path.join(plan.root, 'apps', 'desktop'),
    devMode,
    env: appEnv(config, { builtRenderer: !devMode, cdp: plan.cdp, userData, vite: plan.vite }),
    executable: path.join(PREVIEW_BUNDLE, 'Contents', 'MacOS', 'Electron'),
    logName: `preview-${plan.name}.log`,
    onExit: () => {
      fs.rmSync(previewFile(plan.name), { force: true })
      // Helper processes can still be flushing into it for a moment after the window exits.
      fs.rmSync(userData, { force: true, maxRetries: 10, recursive: true, retryDelay: 300 })
    },
    onState: save,
    ports: { cdp: plan.cdp, vite: plan.vite },
    root: plan.root
  })

  setTimeout(() => process.kill(process.pid, 'SIGTERM'), Date.parse(plan.expiresAt) - Date.now())
  await run
}

async function stopPreviews(target) {
  const previews =
    target === '--all' ? listPreviews() : listPreviews().filter(p => p.root === worktreeRoot(target ?? '.'))

  for (const p of previews) {
    await stopPid(p.supervisorPid)
    // As in stop(): a window that outlives its supervisor (SIGKILLed while still waiting on the
    // window) keeps the checkout's single-instance lock, and the next preview of it can't start.
    await stopPid(p.electronPid)
  }

  return { stopped: previews.map(p => p.name) }
}

// ── CLI ──────────────────────────────────────────────────────────────────────────────────────

const COMMANDS = {
  install: args => install(args),
  preview: args => preview(args),
  'preview-stop': args => stopPreviews(args[0]),
  restart: args => restart(args),
  start: args => start(args),
  status: () => status(),
  stop: () => stop(),
  supervise: args => supervise(args),
  'supervise-preview': args => supervisePreview(args[0]),
  uninstall: () => uninstall(),
  update: () => update()
}

async function main([command, ...args]) {
  const run = COMMANDS[command]

  if (!run) {
    console.error(`usage: dev-app.mjs ${Object.keys(COMMANDS).join(' | ')}`)
    process.exit(2)
  }

  if (process.platform !== 'darwin') {
    throw new Error(`${APP_NAME} is macOS-only`)
  }

  prepareLogDirectory(LOGS)
  const result = await run(args)

  if (result !== undefined) {
    console.log(JSON.stringify(result, null, 2))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message)
    log('errors.log', error.stack ?? error.message)
    process.exit(1)
  })
}
