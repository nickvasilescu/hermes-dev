import { type ChatMessage, chatMessageText } from '@/lib/chat-messages'

/**
 * Bubbles for prompts admitted into the owner's queue.
 *
 * A busy send the owner queues (a send with attachments, a queued follow-up) is drawn as a queue
 * card, not a bubble. The card retires the moment its turn starts, and before this the prompt was
 * then nowhere on screen until the turn ended and history reloaded: a long reply meant seconds to
 * minutes with the reply streaming under no prompt. The window that submitted it parks the bubble
 * it would have drawn (keyed by submission id, built lazily so it carries the synced attachment
 * refs); the pending snapshot that reports the admission `started` takes it into the thread. Its id
 * is the send's own optimistic id (`user-<submission id>`), so the completion receipt binds its
 * stored row exactly as it does for a direct send.
 */
const MAX_PARKED = 32
const parked = new Map<string, () => ChatMessage>()

/** Park the bubble of a send admitted into the owner's queue. A hidden note never gets one. */
export function parkQueuedPromptBubble(submissionId: string, build: () => ChatMessage, displayKind?: string): void {
  if (displayKind === 'hidden') {
    return
  }

  parked.delete(submissionId)
  parked.set(submissionId, build)

  // A queued send withdrawn or deduplicated never starts: the oldest parked bubble goes first.
  if (parked.size > MAX_PARKED) {
    parked.delete(parked.keys().next().value as string)
  }
}

/** Forget a parked bubble (the send failed or was refused). */
export function dropQueuedPromptBubble(submissionId: string): void {
  parked.delete(submissionId)
}

interface PendingRow {
  admission_id?: unknown
  input_id?: unknown
  status?: unknown
  steering?: unknown
}

const parkedIdOf = (row: PendingRow): string | undefined =>
  [row.input_id, row.admission_id].find((id): id is string => typeof id === 'string' && parked.has(id))

/**
 * Take the bubbles of admissions a pending snapshot reports running. Each is taken once; a steer in
 * transfer (`steering`) reads `started` but can still go back to its queue place, so it stays parked.
 */
export function takeStartedQueuedPromptBubbles(pending: unknown): ChatMessage[] {
  if (!Array.isArray(pending) || parked.size === 0) {
    return []
  }

  return (pending as PendingRow[]).flatMap(row => {
    const id = row?.status === 'started' && row.steering !== true ? parkedIdOf(row) : undefined
    const build = id ? parked.get(id) : undefined

    if (!id || !build) {
      return []
    }

    parked.delete(id)

    return [build()]
  })
}

const sameText = (a: ChatMessage, b: ChatMessage) => chatMessageText(a).trim() === chatMessageText(b).trim()

// Already on screen: by id, or as the queued row a resume projected for the same prompt.
const shown = (messages: ChatMessage[], bubble: ChatMessage) =>
  messages.some(
    message => message.id === bubble.id || (message.id.startsWith('user-queued-') && sameText(message, bubble))
  )

/**
 * Draw started queued prompts at the end of the thread, ahead of any reply row of their turn that is
 * already streaming. Returns `messages` itself when there is nothing new to draw.
 */
export function withStartedQueuedPrompts(messages: ChatMessage[], bubbles: ChatMessage[]): ChatMessage[] {
  const fresh = bubbles.filter(bubble => !shown(messages, bubble))

  if (fresh.length === 0) {
    return messages
  }

  let at = messages.length

  while (at > 0 && messages[at - 1].role === 'assistant' && messages[at - 1].pending) {
    at -= 1
  }

  return [...messages.slice(0, at), ...fresh, ...messages.slice(at)]
}

/** Test hook. */
export function resetQueuedPromptBubbles(): void {
  parked.clear()
}
