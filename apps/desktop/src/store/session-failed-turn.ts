import { computed } from 'nanostores'

import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import type { ClientSessionState } from '@/app/types'
import { stableRecord } from '@/lib/stable-array'

import { $sessionStates, runtimeSessionOwner } from './session-states'

/** ms epoch the chat's last turn failed, or undefined while it runs or when it did not fail. A
 *  failure without a timestamp reports 0. */
export function failedTurnSince(state: ClientSessionState): number | undefined {
  if (state.busy || state.turnLive) {
    return
  }

  const last = state.messages.findLast(
    message => !message.hidden && (message.role === 'assistant' || message.role === 'user')
  )

  if (last?.role !== 'assistant' || last.pending || !last.error) {
    return
  }

  const since = last.completedAt ?? last.timestamp

  return since === undefined ? 0 : since * 1000
}

let failedAt: Readonly<Record<string, number>> = {}

/**
 * When each chat's last turn failed, by stored id (runtime id when it has none). A failure is the
 * one thing a chat does on its own that brings it back from Settled or Snoozed. Only chats this
 * window has loaded can report one. Keeps its reference until a failure appears or clears, so the
 * sidebar does not re-render on every streamed token.
 */
export const $failedTurnAtBySession = computed($sessionStates, states => {
  const next: Record<string, number> = {}

  for (const [id, state] of Object.entries(states)) {
    const since = failedTurnSince(state)

    if (since !== undefined) {
      const stored = state.storedSessionId ?? id
      const owner = runtimeSessionOwner(id)
      const key =
        owner && typeof owner === 'object'
          ? sessionOwnerKey({ connection_id: owner.connectionId, profile: owner.profile, id: stored })
          : stored
      next[key] = since
    }
  }

  return (failedAt = stableRecord(failedAt, next))
})
