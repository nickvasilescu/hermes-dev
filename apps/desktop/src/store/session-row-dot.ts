import { computed } from 'nanostores'

import { stableRecord } from '@/lib/stable-array'
import type { SessionInfo } from '@/types/hermes'

import { $sessions, lineageAliases, sessionMatchesStoredId } from './session'
import { $sessionsWaitingOnCard, sessionNeedsInput } from './session-card-wait'
import { $sessionDotStateById, type SessionDotState } from './session-dot-state'
import { $sessionStates, runtimeSessionOwner } from './session-states'

type Row = Pick<SessionInfo, 'connection_id' | 'id' | 'profile'>
const ownerKey = (connection?: string, profile?: string) =>
  JSON.stringify([connection || 'local', profile || 'default'])
const rowOwner = (row: Row) => ownerKey(row.connection_id, row.profile)

// Do not let an imported copy on a second machine claim the original's prompt.
// Project only identity edges; resolving lineage against the list on each token is expensive.
type Claim = { id: string; owner: string | null }
let claims: Readonly<Record<string, Claim>> = {}
const $claims = computed([$sessionStates, $sessionsWaitingOnCard], states => {
  const next: Record<string, Claim> = {}
  for (const [runtime, state] of Object.entries(states)) {
    if (!sessionNeedsInput(state, runtime)) {
      continue
    }
    const route = runtimeSessionOwner(runtime) ?? state.owner
    const id = state.storedSessionId ?? runtime
    const owner = !route
      ? null
      : typeof route === 'string'
        ? ownerKey('local', route)
        : ownerKey(route.connectionId, route.targetProfile || route.profile)
    const prev = claims[runtime]
    next[runtime] = prev?.id === id && prev.owner === owner ? prev : { id, owner }
  }
  return (claims = stableRecord(claims, next))
})

export const $sessionRowDot = computed([$sessionDotStateById, $claims, $sessions], (dots, waiting, sessions) => {
  const scoped = new Map<string, Set<string>>()
  for (const { id, owner } of Object.values(waiting)) {
    const rows = sessions.filter(row => sessionMatchesStoredId(row, id))
    const owners = new Set(rows.map(rowOwner))
    const proven = owner ?? (owners.size === 1 ? rowOwner(rows[0]) : null)
    if (!proven && !owners.size) {
      continue
    }
    const own = rows.filter(row => rowOwner(row) === proven)
    const aliases = lineageAliases(id, own)
    for (const alias of lineageAliases(id, sessions)) {
      const allowed = scoped.get(alias) ?? new Set<string>()
      if (proven && aliases.includes(alias)) {
        allowed.add(proven)
      }
      scoped.set(alias, allowed)
    }
  }
  return (row: Row): SessionDotState | undefined => {
    const dot = dots[row.id]
    if (dot === 'interrupted') {
      // Queue keys predate multi-owner lists. Never project a lost turn across a shared alias.
      const owners = new Set(sessions.filter(item => sessionMatchesStoredId(item, row.id)).map(rowOwner))
      if (owners.size && (owners.size !== 1 || !owners.has(rowOwner(row)))) {
        return undefined
      }
    }
    const allowed = scoped.get(row.id)
    return dot === 'needs-input' && allowed && !allowed.has(rowOwner(row)) ? undefined : dot
  }
})
