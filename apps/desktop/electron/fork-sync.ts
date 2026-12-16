// Fork-only (see FORK.md): the main-process half of the status bar's upstream-sync item.
//
// In a dev run from a fork checkout it reports how far GitHub's `main` (`origin/main`: fork PRs merge
// there, so the local `main` can lag) trails NousResearch's `main`, the sync job's progress
// (`.git/fork-sync/state.json`, written by scripts/fork/upstream-sync.mjs), and whether the checkout
// moved under this window in a way only a restart picks up (main process, preload, dependencies;
// renderer edits hot-reload).
// Packaged builds and checkouts without an `upstream` remote report `supported: false`.
import { execFile, spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { app, ipcMain } from 'electron'

import type { ForkSyncStatus } from './fork-sync-types'

const execFileAsync = promisify(execFile)

const UPSTREAM = 'upstream'
const ORIGIN = 'origin'
const BASE = 'main'
const FETCH_EVERY_MS = 3 * 60 * 60_000

/** The fork checkout this dev build runs from, or null (packaged build, or not a fork checkout). */
export function forkRepoRoot(appPath: string, isPackaged: boolean): null | string {
  if (isPackaged) {
    return null
  }

  const root = path.resolve(appPath, '..', '..')
  const isFork =
    fs.existsSync(path.join(root, '.git')) && fs.existsSync(path.join(root, 'scripts', 'fork', 'upstream-sync.mjs'))

  return isFork ? root : null
}

/** Changes a running window can't pick up live: main process, preload, dependencies, build config,
 *  and (when serving a production-built renderer without Vite HMR) renderer/shared sources too. */
export function needsRestart(changedFiles: readonly string[], builtRenderer = false): boolean {
  return changedFiles.some(
    file =>
      file.startsWith('apps/desktop/electron/') ||
      file === 'pnpm-lock.yaml' ||
      file === 'apps/desktop/package.json' ||
      file.startsWith('apps/desktop/vite.config') ||
      (builtRenderer &&
        (file.startsWith('apps/desktop/src/') ||
          file === 'apps/desktop/index.html' ||
          file.startsWith('apps/shared/')))
  )
}

export function readSyncState(root: string): Pick<ForkSyncStatus, 'phase' | 'reason' | 'state' | 'updatedAt'> {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(root, '.git', 'fork-sync', 'state.json'), 'utf8'))

    return {
      phase: parsed.phase ?? null,
      reason: parsed.reason ?? null,
      state: typeof parsed.state === 'string' ? parsed.state : 'idle',
      updatedAt: parsed.updatedAt ?? null
    }
  } catch {
    return { phase: null, reason: null, state: 'idle', updatedAt: null }
  }
}

/**
 * Shell line for the detached restarter: wait for the old dev server to free its port, then start over.
 * Hermes Dev (scripts/fork/dev-app.mjs) comes back through its own `start`, so the window returns as
 * Hermes Dev with its updater's bookkeeping, not as a second plain `pnpm run dev` Electron.
 */
export function restartScript(desktopDir: string, port: number, viaDevApp = false): string {
  const dir = desktopDir.replaceAll("'", "'\\''")

  return [
    `while lsof -nP -iTCP:${port} -sTCP:LISTEN >/dev/null 2>&1; do sleep 1; done`,
    `cd '${dir}' && exec ${viaDevApp ? 'node ../../scripts/fork/dev-app.mjs start' : 'pnpm run dev'}`
  ].join('; ')
}

/** True when this window is Hermes Dev, the bundle scripts/fork/dev-app.mjs installs and runs. */
export function isDevAppRun(execPath: string, root: string): boolean {
  return execPath.includes('/Hermes Dev.app/') && fs.existsSync(path.join(root, 'scripts', 'fork', 'dev-app.mjs'))
}

interface ForkSyncOptions {
  resolveGitBinary?: () => null | string
}

export function registerForkSyncIpc({ resolveGitBinary }: ForkSyncOptions): void {
  const root = forkRepoRoot(app.getAppPath(), app.isPackaged)
  const gitBin = () => resolveGitBinary?.() || 'git'

  const git = async (args: string[]) =>
    (await execFileAsync(gitBin(), args, { cwd: root ?? undefined, maxBuffer: 16 * 1024 * 1024 })).stdout.trim()

  let bootSha: null | string = null
  let lastFetch = 0
  let fetching: null | Promise<void> = null

  if (root) {
    void git(['rev-parse', 'HEAD']).then(
      sha => (bootSha = sha),
      () => undefined
    )

    try {
      lastFetch = fs.statSync(path.join(root, '.git', 'FETCH_HEAD')).mtimeMs
    } catch {
      lastFetch = 0
    }
  }

  const fetchUpstream = () =>
    (fetching ??= git(['fetch', '--quiet', UPSTREAM, BASE])
      .then(() => git(['fetch', '--quiet', ORIGIN, BASE]))
      .then(() => {
        lastFetch = Date.now()
      })
      .catch(() => undefined)
      .finally(() => {
        fetching = null
      }))

  const status = async (): Promise<ForkSyncStatus> => {
    if (!root) {
      return { supported: false }
    }

    try {
      await git(['remote', 'get-url', UPSTREAM])
    } catch {
      return { supported: false }
    }

    if (Date.now() - lastFetch > FETCH_EVERY_MS) {
      void fetchUpstream()
    }

    const [behind, head] = await Promise.all([
      git(['rev-list', '--count', `${ORIGIN}/${BASE}..${UPSTREAM}/${BASE}`]).then(Number, () => 0),
      git(['rev-parse', 'HEAD']).catch(() => bootSha)
    ])

    const changed =
      bootSha && head && head !== bootSha
        ? (await git(['diff', '--name-only', bootSha, head]).catch(() => '')).split('\n')
        : []

    const builtRenderer = process.env.HERMES_DESKTOP_BUILT_RENDERER === '1'

    return {
      ...readSyncState(root),
      behind,
      fetchedAt: lastFetch || null,
      restartNeeded: needsRestart(changed, builtRenderer),
      supported: true
    }
  }

  ipcMain.handle('hermes:fork-sync:status', () => status())

  ipcMain.handle('hermes:fork-sync:check', async () => {
    await fetchUpstream()

    return status()
  })

  // Dev runs only: `pnpm run dev` (concurrently -k) tears the Vite server down with this window,
  // so a plain app relaunch would come back without a renderer. Start a fresh `pnpm run dev`
  // that waits for the old server's port to close, then quit normally.
  ipcMain.handle('hermes:fork-sync:restart', () => {
    const devServer = process.env.HERMES_DESKTOP_DEV_SERVER

    if (!root || !devServer || process.platform === 'win32') {
      return { ok: false, error: 'Restart from here works only in a dev run on macOS or Linux.' }
    }

    const port = Number(new URL(devServer).port) || 5174
    const env = { ...process.env }

    for (const key of Object.keys(env)) {
      if (key === 'HERMES_DESKTOP_DEV_SERVER' || key.startsWith('ELECTRON_') || key.startsWith('npm_')) {
        delete env[key]
      }
    }

    const logPath = path.join(root, '.git', 'fork-sync', 'dev-restart.log')
    fs.mkdirSync(path.dirname(logPath), { recursive: true })
    const log = fs.openSync(logPath, 'w')

    // detached-spawn: ok — the restarter must outlive this window to start its replacement
    const child = spawn(
      '/bin/sh',
      ['-c', restartScript(path.join(root, 'apps', 'desktop'), port, isDevAppRun(process.execPath, root))],
      {
        cwd: root,
        detached: true,
        env,
        stdio: ['ignore', log, log]
      }
    )

    child.unref()
    fs.closeSync(log)
    // A normal quit: main.ts's before-quit handlers stop the backend first.
    setTimeout(() => app.quit(), 150)

    return { ok: true }
  })
}
