import { getLatestSessionMessages } from '@/hermes'
import { $activeGatewayProfile } from '@/store/profile'
import { $connection, $selectedStoredSessionId } from '@/store/session'
import { sessionOwnerRouteFromRow } from '@/store/session-request-router'
import { $sessionStates } from '@/store/session-states'
import { loadTranscriptTail } from '@/store/transcript-tail-cache'
import type { SessionInfo } from '@/types/hermes'

/** Debounce hover prefetch so fast mouse sweeps across the sidebar never spam requests. */
export const HOVER_PREFETCH_DELAY_MS = 80

/** Cooldown before re-prefetching the same cold session on hover/press. */
const PREFETCH_COOLDOWN_MS = 3000

const recentPrefetchAt = new Map<string, number>()
let hoverTimer: number | null = null

function scopeForRow(row: Pick<SessionInfo, 'connection_id' | 'profile'>) {
  const ownerRoute = sessionOwnerRouteFromRow(row)
  const conn = $connection.get()
  const connectionId = ownerRoute?.connectionId || row.connection_id || conn?.connectionId || undefined
  const profile = ownerRoute?.targetProfile || ownerRoute?.profile || row.profile || $activeGatewayProfile.get()

  return connectionId ? { connectionId, profile: profile || 'default' } : profile || undefined
}

function hasWarmRuntime(storedSessionId: string): boolean {
  const states = $sessionStates.get()

  for (const state of Object.values(states)) {
    if (state?.storedSessionId === storedSessionId && state.messages.length > 0) {
      return true
    }
  }

  return false
}

/** Seed the coalesced transcript prefetch cache for a cold session on pointerdown or hover intent.
 *  `startHoistedTranscriptPrefetch` consumes this exact in-flight promise on click. */
export function prefetchSessionOnIntent(
  row: Pick<SessionInfo, 'connection_id' | 'id' | 'profile' | 'provisional'>,
  now = Date.now()
): boolean {
  if (!row.id || row.provisional) {
    return false
  }

  if ($selectedStoredSessionId.get() === row.id || hasWarmRuntime(row.id)) {
    return false
  }

  const scope = scopeForRow(row)
  const key = `${typeof scope === 'string' ? scope : `${scope?.connectionId ?? ''}:${scope?.profile ?? ''}`}::${row.id}`
  const last = recentPrefetchAt.get(key)

  if (last !== undefined && now - last < PREFETCH_COOLDOWN_MS) {
    return false
  }

  recentPrefetchAt.set(key, now)

  if (recentPrefetchAt.size > 64) {
    const oldest = recentPrefetchAt.keys().next().value

    if (oldest !== undefined) {
      recentPrefetchAt.delete(oldest)
    }
  }

  void getLatestSessionMessages(row.id, scope, { handoff: 'seed' }).catch(() => undefined)
  // Decode the existing snapshot while the authoritative page is in flight.
  // This never publishes a transcript; resume still verifies its own scope.
  if (scope) {
    loadTranscriptTail(row.id, scope)
  }

  return true
}

/** Schedule a debounced hover prefetch (canceled if the cursor leaves before HOVER_PREFETCH_DELAY_MS). */
export function scheduleHoverPrefetch(
  row: Pick<SessionInfo, 'connection_id' | 'id' | 'profile' | 'provisional'>
): void {
  cancelHoverPrefetch()

  if (!row.id || row.provisional) {
    return
  }

  hoverTimer = window.setTimeout(() => {
    hoverTimer = null
    prefetchSessionOnIntent(row)
  }, HOVER_PREFETCH_DELAY_MS)
}

/** Cancel any pending hover prefetch timer. */
export function cancelHoverPrefetch(): void {
  if (hoverTimer !== null) {
    window.clearTimeout(hoverTimer)
    hoverTimer = null
  }
}

/** Test hook to clear cooldown state between unit tests. */
export function _resetSessionPrefetchForTests(): void {
  cancelHoverPrefetch()
  recentPrefetchAt.clear()
}
