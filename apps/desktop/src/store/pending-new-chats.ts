import { atom } from 'nanostores'

import type { AgentProfileRoute } from './profile'

/**
 * New chats between Send and the moment their real row exists (T3 shows a thread the instant it
 * is sent). Creating a chat can take seconds: a worktree, waking the agent's gateway, then
 * `session.create` starting the agent and its tools. Until the create returns there is no stored
 * id and no row, so the Inbox draws these as cards in the spot the row will take.
 *
 * This window's presentation only: in memory, never persisted. A pending chat leaves the moment
 * the optimistic row is published, or when the send fails or is abandoned.
 */
export type PendingNewChatPhase = 'starting' | 'worktree'

export interface PendingNewChat {
  /** Local token; never a session id. */
  id: string
  /** The words sent: the card's title until the row's own title arrives. */
  title: string
  owner: AgentProfileRoute
  /** Null: no folder (Home). */
  cwd: null | string
  /** The composer draft key the words were sent from, so its draft card steps aside meanwhile. */
  draftKey: null | string
  phase: PendingNewChatPhase
  /** When Send was pressed (ms). */
  startedAt: number
}

export type PendingNewChatInput = Omit<PendingNewChat, 'id' | 'phase' | 'startedAt'>

export const $pendingNewChats = atom<readonly PendingNewChat[]>([])

let nextId = 0

function remove(id: string): void {
  const current = $pendingNewChats.get()

  if (current.some(chat => chat.id === id)) {
    $pendingNewChats.set(current.filter(chat => chat.id !== id))
  }
}

/**
 * Show a pending card for a send that is creating its chat. Returns the one way to retire it,
 * safe to call more than once: on the optimistic row (success) and in the send's `finally`.
 */
export function beginPendingNewChat(input: PendingNewChatInput, now = Date.now()): () => void {
  nextId += 1
  const id = `pending-new-chat:${nextId}`

  $pendingNewChats.set([{ ...input, id, phase: 'starting', startedAt: now }, ...$pendingNewChats.get()])

  return () => remove(id)
}

/** Say what the newest pending chat is waiting on. Worktrees are made before the create, in the
 *  send that is pending, so the newest one is the one this step belongs to. */
export function setNewestPendingNewChatPhase(phase: PendingNewChatPhase): void {
  const [newest, ...rest] = $pendingNewChats.get()

  if (newest && newest.phase !== phase) {
    $pendingNewChats.set([{ ...newest, phase }, ...rest])
  }
}
