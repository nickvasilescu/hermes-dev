// Fork-only (FORK.md): usage limits of other AI apps installed on this Mac, for the Usage page's
// "Other apps" section (T3 Code shows the same). Each app is read through its own official CLI
// command, never its private APIs or credential files: an app that isn't installed is left out, and
// one that can't report here says why in its own words.
//
//   Antigravity   `agy usage --json`     weekly + 5-hour windows per model group
//   Grok Build    `grok usage --json`    only on Grok's daemon route; the shell route says so
//
// Machine facts belong to Electron (apps/desktop/AGENTS.md), and these apps live on this machine
// whichever Hermes backend the window is connected to.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { ipcMain } from 'electron'

import { ensureLoginShellPath } from './shell-path'
import type { UsageSourceGroup, UsageSourceResult, UsageSourceWindow } from './usage-sources-types'

/** A read this fresh is reused: the page polls every 2 minutes and the rail every 5. */
const CACHE_MS = 90_000
const READ_TIMEOUT_MS = 20_000
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024

type Outcome = Pick<UsageSourceResult, 'groups' | 'message' | 'status'>

interface CliRun {
  code: null | number
  stdout: string
  stderr: string
  timedOut: boolean
}

interface UsageSource {
  id: string
  name: string
  command: string
  args: readonly string[]
  outcome: (run: CliRun) => Outcome
}

const clampPercent = (value: number) => Math.max(0, Math.min(100, value))

const unavailable = (message: string): Outcome => ({ groups: [], message, status: 'unavailable' })
const failed = (message: string): Outcome => ({ groups: [], message, status: 'error' })

/** The first line a CLI printed on stderr, without its `Error:` prefix. */
function stderrLine(stderr: string): null | string {
  const line = stderr
    .split('\n')
    .map(entry => entry.trim())
    .find(Boolean)

  return line ? line.replace(/^error:\s*/i, '') : null
}

const WINDOW_LABELS: Record<string, string> = { '5h': '5-hour', daily: 'Daily', monthly: 'Monthly', weekly: 'Weekly' }

function antigravityWindow(bucket: Record<string, unknown>, index: number): UsageSourceWindow | null {
  const remaining = Number(bucket.remaining_fraction)

  if (!Number.isFinite(remaining)) {
    return null
  }

  const window = typeof bucket.window === 'string' ? bucket.window : ''
  const name = typeof bucket.name === 'string' ? bucket.name.replace(/\s+limit remaining$/i, '').trim() : ''
  const resetsAt = typeof bucket.reset_time === 'string' && bucket.reset_time ? bucket.reset_time : null

  return {
    id: typeof bucket.id === 'string' && bucket.id ? bucket.id : `${window || 'window'}-${index}`,
    label: WINDOW_LABELS[window] ?? (name || window || `Window ${index + 1}`),
    resetsAt,
    usedPercent: clampPercent((1 - remaining) * 100)
  }
}

/** `agy usage --json`: `{status, response, command: {data: {groups: [{name, buckets: [...]}]}}}`. */
export function antigravityOutcome(run: CliRun): Outcome {
  let doc: Record<string, any>

  try {
    doc = JSON.parse(run.stdout)
  } catch {
    return failed(stderrLine(run.stderr) ?? 'Antigravity answered with something Hermes couldn’t read.')
  }

  if (doc?.status !== 'SUCCESS') {
    const said = typeof doc?.response === 'string' ? doc.response.trim() : ''

    return failed(said || stderrLine(run.stderr) || 'Antigravity couldn’t read its usage.')
  }

  const rawGroups: unknown[] = Array.isArray(doc.command?.data?.groups) ? doc.command.data.groups : []

  const groups: UsageSourceGroup[] = rawGroups.flatMap((group, index) => {
    if (!group || typeof group !== 'object') {
      return []
    }

    const { buckets, name } = group as { buckets?: unknown; name?: unknown }
    const windows = (Array.isArray(buckets) ? buckets : [])
      .map((bucket, at) => (bucket && typeof bucket === 'object' ? antigravityWindow(bucket, at) : null))
      .filter((window): window is UsageSourceWindow => window !== null)

    return windows.length > 0 ? [{ name: typeof name === 'string' && name ? name : `Group ${index + 1}`, windows }] : []
  })

  return groups.length > 0
    ? { groups, message: null, status: 'ok' }
    : unavailable('Antigravity reported no limits for this account.')
}

/**
 * `grok usage --json` reads the plan only on Grok's daemon route; the shell route (and a signed-out
 * CLI) exits 1 with a one-line reason, which is the honest thing to show. Its JSON has no published
 * schema yet, so a successful answer is reported as unread rather than guessed at.
 */
export function grokOutcome(run: CliRun): Outcome {
  if (run.code === 0) {
    return /managed by your team/i.test(run.stdout)
      ? unavailable('Usage limits are managed by your team.')
      : unavailable('Grok Build reported its limits in a format Hermes doesn’t read yet.')
  }

  return unavailable(stderrLine(run.stderr) ?? 'Grok Build couldn’t report its limits.')
}

const SOURCES: readonly UsageSource[] = [
  { id: 'antigravity', name: 'Antigravity', command: 'agy', args: ['usage', '--json'], outcome: antigravityOutcome },
  { id: 'grok-build', name: 'Grok Build', command: 'grok', args: ['usage', '--json'], outcome: grokOutcome }
]

/** The command's executable on PATH (the login-shell PATH, merged in at startup), or null. */
export function findExecutable(command: string, env: NodeJS.ProcessEnv = process.env): null | string {
  const names = process.platform === 'win32' ? [`${command}.exe`, `${command}.com`] : [command]

  for (const dir of String(env.PATH || '')
    .split(path.delimiter)
    .filter(Boolean)) {
    for (const name of names) {
      const candidate = path.join(dir, name)

      try {
        fs.accessSync(candidate, fs.constants.X_OK)

        if (fs.statSync(candidate).isFile()) {
          return candidate
        }
      } catch {
        // not here; keep looking
      }
    }
  }

  return null
}

function runCli(file: string, args: readonly string[]): Promise<CliRun> {
  return new Promise(resolve => {
    const child = execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        env: { ...process.env, NO_COLOR: '1' },
        maxBuffer: MAX_OUTPUT_BYTES,
        timeout: READ_TIMEOUT_MS,
        windowsHide: true
      },
      (error, stdout, stderr) => {
        const code = error ? (typeof error.code === 'number' ? error.code : null) : 0

        resolve({ code, stderr: String(stderr ?? ''), stdout: String(stdout ?? ''), timedOut: Boolean(error?.killed) })
      }
    )

    // Nothing to say on stdin: an app that waits on it must not hold the read open.
    child.stdin?.end()
  })
}

const cache = new Map<string, UsageSourceResult>()
const inflight = new Map<string, Promise<UsageSourceResult>>()

async function readSource(source: UsageSource, file: string): Promise<UsageSourceResult> {
  const run = await runCli(file, source.args)

  const outcome = run.timedOut
    ? failed(`${source.name} didn’t answer in time.`)
    : run.code === null && !run.stdout
      ? failed(stderrLine(run.stderr) ?? `Couldn’t run ${source.command}.`)
      : source.outcome(run)

  const result: UsageSourceResult = { fetchedAt: Date.now(), id: source.id, name: source.name, ...outcome }

  cache.set(source.id, result)

  return result
}

/** Every installed app's limits, read at most every 90 seconds unless `force`d (the page's Refresh). */
export async function readUsageSources({ force = false }: { force?: boolean } = {}): Promise<UsageSourceResult[]> {
  await ensureLoginShellPath()

  const reads = SOURCES.map(source => {
    const file = findExecutable(source.command)

    if (!file) {
      cache.delete(source.id)

      return null
    }

    const cached = cache.get(source.id)

    if (!force && cached && Date.now() - cached.fetchedAt < CACHE_MS) {
      return Promise.resolve(cached)
    }

    let pending = inflight.get(source.id)

    if (!pending) {
      pending = readSource(source, file).finally(() => inflight.delete(source.id))
      inflight.set(source.id, pending)
    }

    return pending
  })

  return (await Promise.all(reads)).filter((result): result is UsageSourceResult => result !== null)
}

export function registerUsageSourcesIpc(): void {
  ipcMain.handle('hermes:usage-sources:read', (_event, options?: { force?: boolean }) =>
    readUsageSources({ force: options?.force === true })
  )
}
