import { atom } from 'nanostores'

import { getApiRequestConnection } from '@/api/client'
import { getHermesConfigRecord, saveHermesConfig } from '@/hermes'
import type { SessionInfo } from '@/types/hermes'

/**
 * The profile's PR settle rules (T3's automatic settlement), in config.yaml under `sessions`:
 *
 * - `settle_on_pr_close` (default true): a chat settles once its PR merges or closes.
 * - `keep_chats_with_pr` (default false): a PR keeps the chat in the inbox; for now that means no
 *   PR-close settling either.
 *
 * The backend owns them so the CLI, Desktop and the gateway's own PR watcher follow one switch.
 * An absent key reads as its default; the read is sparse (`includeDefaults: false`) so a default
 * never gets written back by a save of the other key.
 */
export interface PrSettleConfig {
  settleOnPrClose: boolean
  keepChatsWithPr: boolean
}

export const PR_SETTLE_DEFAULTS: PrSettleConfig = { keepChatsWithPr: false, settleOnPrClose: true }

export interface PrSettleScope {
  /** Empty for the window's own connection. */
  connectionId: string
  profile: string
}

export const prSettleScopeKey = (scope: PrSettleScope) => `${scope.connectionId}\0${scope.profile}`

/** The config a chat answers to: its own connection and profile. */
export function prSettleScopeOfRow(row: Pick<SessionInfo, 'connection_id' | 'profile'>): PrSettleScope {
  const own = getApiRequestConnection() ?? 'local'
  const tag = row.connection_id?.trim() || ''
  const connectionId = tag && tag !== 'local' && tag !== own ? tag : ''

  return { connectionId, profile: row.profile?.trim() || 'default' }
}

const requestScope = (scope: PrSettleScope) =>
  scope.connectionId ? { connectionId: scope.connectionId, profile: scope.profile } : scope.profile

export function parsePrSettleConfig(record: unknown): PrSettleConfig {
  const sessions = (record as { sessions?: unknown } | null)?.sessions
  const raw = sessions && typeof sessions === 'object' ? (sessions as Record<string, unknown>) : {}

  return {
    keepChatsWithPr:
      typeof raw.keep_chats_with_pr === 'boolean' ? raw.keep_chats_with_pr : PR_SETTLE_DEFAULTS.keepChatsWithPr,
    settleOnPrClose:
      typeof raw.settle_on_pr_close === 'boolean' ? raw.settle_on_pr_close : PR_SETTLE_DEFAULTS.settleOnPrClose
  }
}

/** Whether a merged or closed PR settles the chat. Undefined until the profile's config is read. */
export function prCloseSettles(config: PrSettleConfig | undefined): boolean | undefined {
  return config ? config.settleOnPrClose && !config.keepChatsWithPr : undefined
}

/** Last known rules per (connection, profile); absent until read. Components read
 *  `useStore($prSettleConfigs)[key]`, never a helper that calls `.get()`. */
export const $prSettleConfigs = atom<Record<string, PrSettleConfig>>({})

const inflight = new Map<string, Promise<PrSettleConfig | undefined>>()
// Bumped by every save: a read that started before it must not paint over the newer choice.
const generation = new Map<string, number>()

/** Reads the profile's rules. An unreadable config stays unknown (nothing auto-settles on a guess)
 *  and the next call asks again. */
export function loadPrSettleConfig(scope: PrSettleScope): Promise<PrSettleConfig | undefined> {
  const key = prSettleScopeKey(scope)

  if (typeof window === 'undefined' || !window.hermesDesktop) {
    return Promise.resolve(undefined)
  }

  const pending = inflight.get(key)

  if (pending) {
    return pending
  }

  const started = generation.get(key) ?? 0

  const request = getHermesConfigRecord(requestScope(scope), { includeDefaults: false })
    .then(record => {
      if ((generation.get(key) ?? 0) !== started) {
        return $prSettleConfigs.get()[key]
      }

      const config = parsePrSettleConfig(record)
      $prSettleConfigs.set({ ...$prSettleConfigs.get(), [key]: config })

      return config
    })
    .catch(() => undefined)
    .finally(() => inflight.delete(key))

  inflight.set(key, request)

  return request
}

const CONFIG_KEYS: Record<keyof PrSettleConfig, string> = {
  keepChatsWithPr: 'keep_chats_with_pr',
  settleOnPrClose: 'settle_on_pr_close'
}

/** Writes one rule (a sparse patch: the backend deep-merges). Paints at once and rolls back if the
 *  save fails, rethrowing so the caller can say so. */
export async function savePrSettleRule(
  scope: PrSettleScope,
  rule: keyof PrSettleConfig,
  value: boolean
): Promise<void> {
  const key = prSettleScopeKey(scope)
  const before = $prSettleConfigs.get()[key]

  generation.set(key, (generation.get(key) ?? 0) + 1)
  $prSettleConfigs.set({ ...$prSettleConfigs.get(), [key]: { ...(before ?? PR_SETTLE_DEFAULTS), [rule]: value } })

  try {
    await saveHermesConfig({ sessions: { [CONFIG_KEYS[rule]]: value } }, requestScope(scope))
  } catch (err) {
    const next = { ...$prSettleConfigs.get() }

    if (before === undefined) {
      delete next[key]
    } else {
      next[key] = before
    }

    $prSettleConfigs.set(next)

    throw err
  }
}

/** Test seam. */
export function resetPrSettleConfigForTests(): void {
  $prSettleConfigs.set({})
  inflight.clear()
  generation.clear()
}
