import { atom } from 'nanostores'

import { getApiRequestConnection } from '@/api/client'
import { getHermesConfigRecord, saveHermesConfig } from '@/hermes'

import type { SessionOwnerRoute } from './session-request-router'

/**
 * `worktree: true` in a profile's config.yaml: "start every new session in a git repo in its own
 * worktree" (T3's environment-level default thread mode). The backend owns it, so `hermes` in a
 * terminal (as if `-w` were passed) and Desktop's new chats follow the same switch. A folder's own
 * Local / New worktree pick (new-chat-worktree.ts) still wins over it.
 */
export interface WorktreeDefaultScope {
  /** Empty for the window's own connection. */
  connectionId: string
  profile: string
}

export function worktreeDefaultScope(
  route: null | SessionOwnerRoute | undefined,
  profile: null | string | undefined
): WorktreeDefaultScope {
  const own = getApiRequestConnection() ?? 'local'
  const connectionId = route?.connectionId && route.connectionId !== own ? route.connectionId : ''

  return { connectionId, profile: route?.targetProfile || route?.profile || profile || 'default' }
}

/** The key of a scope in `$worktreeDefaults`. Components read `useStore($worktreeDefaults)[key]`,
 *  never `cachedWorktreeDefault` (the React Compiler would memoize that read). */
export const worktreeDefaultKey = (scope: WorktreeDefaultScope) => `${scope.connectionId}\0${scope.profile}`

const requestScope = (scope: WorktreeDefaultScope) =>
  scope.connectionId ? { connectionId: scope.connectionId, profile: scope.profile } : scope.profile

/** Last known value per (connection, profile); absent until read. */
export const $worktreeDefaults = atom<Record<string, boolean>>({})

const inflight = new Map<string, Promise<boolean>>()
// Bumped by every save: a read that started before it must not paint over the newer choice.
const generation = new Map<string, number>()

function remember(key: string, on: boolean): void {
  if ($worktreeDefaults.get()[key] !== on) {
    $worktreeDefaults.set({ ...$worktreeDefaults.get(), [key]: on })
  }
}

export function cachedWorktreeDefault(scope: WorktreeDefaultScope): boolean | undefined {
  return $worktreeDefaults.get()[worktreeDefaultKey(scope)]
}

/** Reads the profile's `worktree` key. An unreadable config counts as off (Local), uncached, so
 *  the next new chat asks again. */
export function loadWorktreeDefault(scope: WorktreeDefaultScope): Promise<boolean> {
  const key = worktreeDefaultKey(scope)

  if (typeof window === 'undefined' || !window.hermesDesktop) {
    return Promise.resolve(false)
  }

  const pending = inflight.get(key)

  if (pending) {
    return pending
  }

  const started = generation.get(key) ?? 0

  const request = getHermesConfigRecord(requestScope(scope), { includeDefaults: false })
    .then(record => {
      const on = record?.worktree === true

      if ((generation.get(key) ?? 0) !== started) {
        return $worktreeDefaults.get()[key] ?? on
      }

      remember(key, on)

      return on
    })
    .catch(() => false)
    .finally(() => inflight.delete(key))

  inflight.set(key, request)

  return request
}

/** The value a send should act on: the one the landing showed when known, else a fresh read. */
export async function worktreeDefaultFor(scope: WorktreeDefaultScope): Promise<boolean> {
  return cachedWorktreeDefault(scope) ?? (await loadWorktreeDefault(scope))
}

/** Writes `worktree` for the profile (a sparse patch: the backend deep-merges). Paints at once and
 *  rolls back if the save fails, rethrowing so the caller can say so. */
export async function saveWorktreeDefault(scope: WorktreeDefaultScope, on: boolean): Promise<void> {
  const key = worktreeDefaultKey(scope)
  const before = $worktreeDefaults.get()[key]

  generation.set(key, (generation.get(key) ?? 0) + 1)
  remember(key, on)

  try {
    await saveHermesConfig({ worktree: on }, requestScope(scope))
  } catch (err) {
    const next = { ...$worktreeDefaults.get() }

    if (before === undefined) {
      delete next[key]
    } else {
      next[key] = before
    }

    $worktreeDefaults.set(next)

    throw err
  }
}
