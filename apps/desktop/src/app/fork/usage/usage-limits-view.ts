// Fork-only (FORK.md): the Usage page's subscription limits, read from the catalog Hermes already
// serves. `model.options` attaches each signed-in provider's usage windows (Codex session/weekly,
// Claude session/week/model weeks, a pool's per-account rows, a window plan's gauges) from the
// backend's usage cache and refreshes that cache in the background (hermes_cli/inventory.py
// `_apply_usage`). Other AI apps on this Mac (Antigravity, Grok Build) arrive from Electron, read
// through their own CLIs (electron/usage-sources.ts). This module only shapes both for display; it
// never invents a number.
import type { ModelOptionProvider, ModelOptionsResult, PlanUsageGauge, ProviderUsageWindow } from '@hermes/shared'

import { DAY, HOUR, MINUTE } from '@/lib/time'

import type { UsageSourceResult } from '../../../../electron/usage-sources-types'

export type LimitAccountState = 'limited' | 'ready' | 'unavailable' | 'unknown'
export type LimitPace = 'ahead' | 'on' | 'under'
export type LimitTone = 'danger' | 'normal' | 'warn'

export interface LimitWindow {
  key: string
  label: string
  /** Share of the allowance still unspent, 0–100. */
  remaining: number
  resetMs: null | number
  /** Share of the window's time still ahead, 0–100: where even spending would leave the bar. Null
   *  when the window's length can't be told from its label. */
  timeLeft: null | number
  /** `model`: the window caps one model family only (Opus/Sonnet week), never the whole login. */
  scope: 'account' | 'model'
}

export interface LimitAccount {
  id: string
  /** Empty for a provider's single login. */
  label: string
  state: LimitAccountState
  /** When a limited account is whole again. */
  resetMs: null | number
  windows: LimitWindow[]
}

export interface LimitProvider {
  slug: string
  name: string
  /** `hermes`: a provider this Hermes uses (from its catalog). `app`: another AI app on this Mac,
   *  read through its own CLI (electron/usage-sources.ts). */
  origin: 'app' | 'hermes'
  /** The profile's default provider. */
  current: boolean
  plan: null | string
  /** The whole provider is cooling down (credential pool) until then. */
  limitedUntilMs: null | number
  accounts: LimitAccount[]
}

export interface LimitHeadline {
  provider: LimitProvider
  account: LimitAccount
  window: LimitWindow
}

/** An app that's installed but can't report its limits here, with its reason. */
export interface LimitAppNote {
  id: string
  name: string
  message: string
}

export interface UsageLimitsView {
  providers: LimitProvider[]
  /** Signed-in providers that report no limits to Hermes (named so their absence isn't a mystery). */
  silent: string[]
  /** Installed apps that couldn't report, and why. */
  appNotes: LimitAppNote[]
  /** The window closest to its wall: what the rail row warns about. */
  headline: LimitHeadline | null
  /** Accounts (or whole providers) that are out right now. */
  limitedCount: number
}

/** Remaining share at or under which the rail row shows the number, and turns it amber. */
export const LIMIT_NOTICE_PERCENT = 20
export const LIMIT_WARN_PERCENT = 10
/** Bar and pace differ by more than this before the page calls it ahead of or under pace. */
const PACE_SLACK_PERCENT = 5

const WINDOW_LENGTHS: readonly (readonly [RegExp, number])[] = [
  [/session|5[ -]?h|five[ -]?hour/i, 5 * HOUR],
  [/week/i, 7 * DAY],
  [/\bday\b|today|daily/i, DAY],
  [/month/i, 30 * DAY]
]

const GAUGE_LABELS: Record<string, string> = { day: 'Today', month: 'This month', week: 'This week' }

function parseMs(value: null | string | undefined): null | number {
  const ms = value ? Date.parse(value) : NaN

  return Number.isFinite(ms) ? ms : null
}

const clampPercent = (value: number) => Math.max(0, Math.min(100, value))

/** How long a window runs, told from its label (`Session`, `Current week`, `Opus week`, `day`). */
export function windowLengthMs(label: string): null | number {
  return WINDOW_LENGTHS.find(([pattern]) => pattern.test(label))?.[1] ?? null
}

function timeLeftPercent(label: string, resetMs: null | number, nowMs: number): null | number {
  const length = windowLengthMs(label)

  if (length === null || resetMs === null) {
    return null
  }

  const ahead = resetMs - nowMs

  // A reset further out than the window is long means the label lied about the length.
  return ahead > length * 1.05 ? null : Math.round(clampPercent((ahead / length) * 100))
}

/** Spending faster than the window elapses (`ahead`), about even (`on`), or with headroom (`under`). */
export function paceOf(window: LimitWindow): LimitPace | null {
  if (window.timeLeft === null) {
    return null
  }

  const gap = window.remaining - window.timeLeft

  return gap < -PACE_SLACK_PERCENT ? 'ahead' : gap > PACE_SLACK_PERCENT ? 'under' : 'on'
}

/** A bar's colour: out, nearly out, or fine. */
export function toneOf(remaining: number): LimitTone {
  return remaining === 0 ? 'danger' : remaining <= LIMIT_WARN_PERCENT ? 'warn' : 'normal'
}

/** The rail row's signal: nothing while every window has room, amber at or under the notice line,
 *  red once a window or a whole account is out. */
export function headlineTone(view: UsageLimitsView): LimitTone | null {
  if (view.limitedCount > 0) {
    return 'danger'
  }

  const remaining = view.headline?.window.remaining ?? null

  if (remaining === null || remaining > LIMIT_NOTICE_PERCENT) {
    return null
  }

  return remaining === 0 ? 'danger' : 'warn'
}

function wireWindows(windows: readonly ProviderUsageWindow[] | undefined, nowMs: number): LimitWindow[] {
  return (windows ?? []).flatMap((window, index) => {
    const resetMs = parseMs(window.resets_at)

    // A rolled-over window's percentage is history, not what's left now: the next refresh replaces it.
    if (!Number.isFinite(window.used_percent) || (resetMs !== null && resetMs <= nowMs)) {
      return []
    }

    return [
      {
        key: `${window.label}:${index}`,
        label: window.label,
        remaining: Math.round(clampPercent(100 - window.used_percent)),
        resetMs,
        scope: window.scope === 'model' ? 'model' : 'account',
        timeLeft: timeLeftPercent(window.label, resetMs, nowMs)
      }
    ]
  })
}

function gaugeWindows(gauges: readonly PlanUsageGauge[] | undefined, nowMs: number): LimitWindow[] {
  return (gauges ?? []).flatMap((gauge, index) => {
    const resetMs = typeof gauge.resets_at_ms === 'number' ? gauge.resets_at_ms : null

    if (!Number.isFinite(gauge.left_fraction) || (resetMs !== null && resetMs <= nowMs)) {
      return []
    }

    const label = GAUGE_LABELS[gauge.label] ?? gauge.title ?? gauge.label

    return [
      {
        key: `${gauge.label}:${index}`,
        label,
        remaining: Math.round(clampPercent(gauge.left_fraction * 100)),
        resetMs,
        scope: gauge.scope && gauge.scope !== 'all' ? 'model' : 'account',
        timeLeft: timeLeftPercent(gauge.label === 'top_tier' ? '' : label, resetMs, nowMs)
      }
    ]
  })
}

function accountsOf(provider: ModelOptionProvider, nowMs: number): LimitAccount[] {
  const pool = provider.usage?.accounts

  if (pool?.length) {
    return pool.map((entry, index) => {
      const resetMs = parseMs(entry.resets_at)
      const windows = wireWindows(entry.windows, nowMs)
      // A passed reset is not proof of fresh quota, and a "ready" row with nothing to show is unknown.
      const expired = resetMs !== null && resetMs <= nowMs
      const empty = entry.state === 'ready' && windows.length === 0

      return {
        id: entry.id || `account-${index}`,
        label: entry.label || `Account ${index + 1}`,
        resetMs: expired ? null : resetMs,
        state: expired || empty ? 'unknown' : entry.state,
        windows
      }
    })
  }

  const windows = [...wireWindows(provider.usage?.windows, nowMs), ...gaugeWindows(provider.plan_usage?.gauges, nowMs)]

  if (windows.length === 0) {
    return []
  }

  const out = windows.some(window => window.scope === 'account' && window.remaining === 0)

  return [{ id: provider.slug, label: '', resetMs: null, state: out ? 'limited' : 'ready', windows }]
}

function limitedUntil(provider: ModelOptionProvider, nowMs: number): null | number {
  const limit = provider.limit

  if (limit?.scope !== 'account') {
    return null
  }

  const resetMs = parseMs(limit.resets_at)

  return resetMs === null ? Number.POSITIVE_INFINITY : resetMs > nowMs ? resetMs : null
}

/** Signed in, a real remote account (not a local server or a hand-added endpoint). */
function reportsAccount(provider: ModelOptionProvider): boolean {
  return provider.authenticated !== false && provider.auth_type !== 'local' && !provider.is_user_defined
}

function headlineOf(providers: readonly LimitProvider[]): LimitHeadline | null {
  let best: LimitHeadline | null = null

  for (const provider of providers) {
    for (const account of provider.accounts) {
      for (const window of account.windows) {
        if (!best || window.remaining < best.window.remaining) {
          best = { account, provider, window }
        }
      }
    }
  }

  return best
}

/** Another app's report as providers to draw (one per app, one block per model group) and notes for
 *  the apps that couldn't report. */
function appProviders(
  sources: readonly UsageSourceResult[],
  nowMs: number
): { notes: LimitAppNote[]; providers: LimitProvider[] } {
  const providers: LimitProvider[] = []
  const notes: LimitAppNote[] = []

  for (const source of sources) {
    const accounts: LimitAccount[] = source.groups.flatMap(group => {
      const windows = wireWindows(
        group.windows.map(window => ({
          label: window.label,
          resets_at: window.resetsAt,
          scope: 'account' as const,
          used_percent: window.usedPercent
        })),
        nowMs
      )

      if (windows.length === 0) {
        return []
      }

      const out = windows.filter(window => window.remaining === 0)
      const resets = out.map(window => window.resetMs).filter((ms): ms is number => ms !== null)

      return [
        {
          id: `${source.id}:${group.name}`,
          label: source.groups.length > 1 ? group.name : '',
          // A pool is whole again only once every exhausted window has rolled over.
          resetMs: out.length > 0 && resets.length === out.length ? Math.max(...resets) : null,
          state: out.length > 0 ? 'limited' : 'ready',
          windows
        }
      ]
    })

    if (source.status === 'ok' && accounts.length > 0) {
      providers.push({
        accounts,
        current: false,
        limitedUntilMs: null,
        name: source.name,
        origin: 'app',
        plan: null,
        slug: `app:${source.id}`
      })
    } else {
      notes.push({ id: source.id, message: source.message ?? 'No limits reported.', name: source.name })
    }
  }

  return { notes, providers }
}

export function buildUsageLimitsView(
  options: ModelOptionsResult | null | undefined,
  nowMs = Date.now(),
  sources: readonly UsageSourceResult[] = []
): UsageLimitsView {
  const rows = (options?.providers ?? []).filter(reportsAccount)
  const currentSlug = (options?.provider ?? '').trim().toLowerCase()
  const providers: LimitProvider[] = []
  const silent: string[] = []

  for (const row of rows) {
    const accounts = accountsOf(row, nowMs)
    const limitedUntilMs = limitedUntil(row, nowMs)

    if (accounts.length === 0 && limitedUntilMs === null) {
      silent.push(row.name || row.slug)

      continue
    }

    providers.push({
      accounts,
      current: Boolean(row.is_current) || row.slug.toLowerCase() === currentSlug,
      limitedUntilMs,
      name: row.name || row.slug,
      origin: 'hermes',
      plan: row.plan_usage?.plan ?? null,
      slug: row.slug
    })
  }

  providers.sort((a, b) => Number(b.current) - Number(a.current))

  const apps = appProviders(sources, nowMs)
  const all = [...providers, ...apps.providers]

  const limitedCount = all.reduce(
    (count, provider) =>
      count +
      (provider.limitedUntilMs !== null ? 1 : provider.accounts.filter(account => account.state === 'limited').length),
    0
  )

  return { appNotes: apps.notes, headline: headlineOf(all), limitedCount, providers: all, silent }
}

/** `in 42m`, `in 3h 12m`, `in 2d 5h`; null once it has passed or is unknown. */
export function formatResetsIn(resetMs: null | number, nowMs = Date.now()): null | string {
  if (resetMs === null || !Number.isFinite(resetMs)) {
    return null
  }

  const ahead = resetMs - nowMs

  if (ahead <= 0) {
    return null
  }

  if (ahead < HOUR) {
    return `in ${Math.max(1, Math.round(ahead / MINUTE))}m`
  }

  if (ahead < DAY) {
    const hours = Math.floor(ahead / HOUR)
    const minutes = Math.floor((ahead % HOUR) / MINUTE)

    return minutes ? `in ${hours}h ${minutes}m` : `in ${hours}h`
  }

  const days = Math.floor(ahead / DAY)
  const hours = Math.floor((ahead % DAY) / HOUR)

  return hours ? `in ${days}d ${hours}h` : `in ${days}d`
}
