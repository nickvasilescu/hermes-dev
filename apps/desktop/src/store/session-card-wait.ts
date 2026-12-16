import { atom } from 'nanostores'

import type { ClientSessionState } from '@/app/types'

// A poll can only see gateway waits, not device-local consent. A sibling tool can also
// finish while a prompt is open. Keep parked cards independent of that turn-level hint.
const sources = new Map<'approval' | 'clarify' | 'device', readonly string[]>()
export const $sessionsWaitingOnCard = atom<ReadonlySet<string>>(new Set())

export function setSessionsWaitingOnCard(
  ids: readonly string[],
  source: 'approval' | 'clarify' | 'device' = 'approval'
): void {
  sources.set(source, ids)
  const runtimeIds = [...new Set([...sources.values()].flat().filter(Boolean))]
  const current = $sessionsWaitingOnCard.get()

  if (runtimeIds.length !== current.size || runtimeIds.some(id => !current.has(id))) {
    $sessionsWaitingOnCard.set(new Set(runtimeIds))
  }
}

/** Whether a session waits on the user: its turn is blocked on a prompt, or a card
 *  is parked for it. What tells a person that a chat is waiting asks this. */
export const sessionNeedsInput = (state: ClientSessionState | undefined, runtimeId: string): boolean =>
  Boolean(state?.needsInput) || $sessionsWaitingOnCard.get().has(runtimeId)
