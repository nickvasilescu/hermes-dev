// Fork-only (FORK.md § Hermes Dev): the checkout updater for the windows scripts/fork/dev-app.mjs runs.
//
// Hermes Dev runs the fork checkout, so upstream's checkout strategy hands an "Update" click to
// `hermes update` on that checkout. That update fights the dev app's own updater, closes the window
// and prunes apps/desktop/node_modules, so the app can't start again. Here the click runs the dev
// app's updater instead (fast-forward `main` to `origin/main`, reinstall when the lockfile moved)
// and restarts the window when the update needs a restart. Preview windows run a chat's worktree
// for a live check and never update. main.ts loads this module in place of ./checkout; every
// other run gets upstream's strategy unchanged.

import { execFile, spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'

import {
  type CheckoutStrategy,
  type CheckoutStrategyDeps,
  createCheckoutStrategy as createSourceCheckoutStrategy
} from './checkout'

import type { UpdaterApplyResultWire, UpdaterStatusWire } from './index'

export type DevAppRun = 'app' | 'preview'

/** What `dev-app.mjs update` prints (a fast-forward summary plus its restart decision). */
export interface DevAppUpdateSummary {
  decision?: 'deferred' | 'none' | 'restart'
  reason?: string
  status: string
}

/** The dev app's launcher as this window drives it. */
export interface DevAppLauncher {
  /** One updater run, the same one the LaunchAgent makes every 5 minutes. */
  update(): Promise<DevAppUpdateSummary>
  /** Restart this window from a process that outlives it. */
  restart(): void
}

type StrategyDeps = Pick<CheckoutStrategyDeps, 'emitUpdateProgress' | 'markQuittingForHandoff' | 'rememberLog'>

const LAUNCHER_SCRIPT = path.join(
  os.homedir(),
  'Library',
  'Application Support',
  'Hermes Dev',
  'launcher',
  'dev-app.mjs'
)
const UPDATE_TIMEOUT_MS = 10 * 60_000
const PREVIEW_MESSAGE = 'Preview windows run a worktree for a live check and never update.'
const BUSY_MESSAGE = 'Hermes Dev is already updating. Try again in a minute.'

/** Which dev-app window this is, from the bundle Electron runs out of; null for every other run. */
export function devAppRun(execPath: string): DevAppRun | null {
  if (execPath.includes('/Hermes Dev.app/Contents/')) {
    return 'app'
  }

  return execPath.includes('/Hermes Preview.app/Contents/') ? 'preview' : null
}

/** The launcher copy the bundle and the LaunchAgent run, under this Electron as Node (as the bundle's bootstrap does). */
export function electronLauncher(
  script: string = LAUNCHER_SCRIPT,
  execPath: string = process.execPath,
  devMode: boolean = process.env.HERMES_DESKTOP_BUILT_RENDERER !== '1'
): DevAppLauncher {
  const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' }

  return {
    update: () =>
      new Promise((resolve, reject) => {
        execFile(execPath, [script, 'update'], { env, timeout: UPDATE_TIMEOUT_MS }, (error, stdout) => {
          if (error) {
            return reject(error)
          }

          try {
            resolve(JSON.parse(stdout) as DevAppUpdateSummary)
          } catch (parseError) {
            reject(parseError)
          }
        })
      }),
    restart: () => {
      // detached-spawn: ok — the restarter stops this window and starts its replacement
      spawn(execPath, [script, 'restart', ...(devMode ? ['--dev'] : [])], {
        detached: true,
        env,
        stdio: 'ignore'
      }).unref()
    }
  }
}

function previewStrategy(): CheckoutStrategy {
  return {
    mechanism: 'external',
    check: async (): Promise<UpdaterStatusWire> => ({
      supported: false,
      mechanism: 'external',
      reason: 'dev-app-preview',
      message: PREVIEW_MESSAGE,
      fetchedAt: Date.now()
    }),
    apply: async (): Promise<UpdaterApplyResultWire> => ({
      ok: false,
      mechanism: 'external',
      error: 'dev-app-preview',
      message: PREVIEW_MESSAGE
    })
  }
}

function refusal(summary: DevAppUpdateSummary): string | null {
  if (summary.status === 'skipped') {
    return `Hermes Dev didn't update: ${summary.reason ?? 'its updater skipped this run'}.`
  }

  return summary.status === 'another update is running' ? BUSY_MESSAGE : null
}

async function applyThroughLauncher(launcher: DevAppLauncher, deps: StrategyDeps): Promise<UpdaterApplyResultWire> {
  deps.emitUpdateProgress({ stage: 'pull', message: 'Updating Hermes Dev from origin/main…', percent: null })

  let summary: DevAppUpdateSummary

  try {
    summary = await launcher.update()
  } catch (error) {
    summary = {
      status: 'skipped',
      reason: `its updater failed (${error instanceof Error ? error.message : String(error)})`
    }
  }

  deps.rememberLog(`[updates] dev-app update: ${JSON.stringify(summary)}`)
  const refused = refusal(summary)

  if (refused) {
    deps.emitUpdateProgress({ stage: 'error', message: refused, percent: null })

    return { ok: false, mechanism: 'posix-handoff', error: 'dev-app-update-skipped', message: refused }
  }

  // `deferred` is the updater waiting because this window is in front: the click is the go-ahead.
  if (summary.decision !== 'deferred') {
    return { ok: true, mechanism: 'posix-handoff', updateAvailable: false }
  }

  deps.emitUpdateProgress({ stage: 'restart', message: 'Restarting Hermes Dev on the updated checkout…', percent: 100 })
  deps.markQuittingForHandoff()
  launcher.restart()

  return { ok: true, mechanism: 'posix-handoff', handedOff: true }
}

/** Upstream's checkout strategy, with apply (and, in a preview, check) owned by the dev app. */
export function devAppUpdateStrategy(
  run: DevAppRun,
  source: CheckoutStrategy,
  launcher: DevAppLauncher,
  deps: StrategyDeps
): CheckoutStrategy {
  if (run === 'preview') {
    return previewStrategy()
  }

  return {
    mechanism: source.mechanism,
    check: opts => source.check(opts),
    apply: () => applyThroughLauncher(launcher, deps)
  }
}

/** The checkout strategy main.ts uses: upstream's, except in a window dev-app.mjs runs. */
export function createCheckoutStrategy(deps: CheckoutStrategyDeps): CheckoutStrategy {
  const source = createSourceCheckoutStrategy(deps)
  const run = devAppRun(process.execPath)

  return run ? devAppUpdateStrategy(run, source, electronLauncher(), deps) : source
}
