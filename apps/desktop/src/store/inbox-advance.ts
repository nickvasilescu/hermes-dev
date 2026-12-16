/**
 * Settle-and-advance in the Inbox view (after T3 Code's `settleAndAdvance.ts` and its sidebar's
 * `planForwardNavigation`). When you park the chat you are looking at (Settle, Snooze, ⌘⇧S), the
 * card below it opens. It wraps to the top, and with no card left a new chat starts. Parking any
 * other chat never moves the view. ⌘Enter sends and then goes to the next card without wrapping.
 *
 * The mounted Inbox registers the handlers. With none registered (Agents view) callers decline,
 * so a chat settles in place and the chord passes through.
 */

/** The card after `current` in `order`. It wraps to the top unless `wrap` is false. Null when
 *  `current` is not listed or nothing follows it. */
export function nextInboxKey(order: readonly string[], current: string, wrap = true): null | string {
  const index = order.indexOf(current)

  if (index < 0) {
    return null
  }

  const candidates = wrap ? [...order.slice(index + 1), ...order.slice(0, index)] : order.slice(index + 1)

  return candidates[0] ?? null
}

export interface InboxAdvance {
  /** ⌘⇧S: settle the open chat and move on, or bring back a settled one you opened from the shelf.
   *  False when the open chat is not in the Inbox. */
  toggleSettleOpen: () => boolean
  /** ⌘Enter: what to run once the open chat's message is sent. Null when the open chat is no card. */
  planSendAdvance: () => (() => void) | null
}

let registered: InboxAdvance | null = null
let keyRepeating = false

const noteRepeat = (event: KeyboardEvent) => {
  keyRepeating = event.repeat
}

/** The Inbox's handlers while it is mounted; answers the cleanup. */
export function registerInboxAdvance(advance: InboxAdvance): () => void {
  registered = advance
  // Capture phase runs before the keybind dispatcher, which passes no event to its handlers.
  window.addEventListener('keydown', noteRepeat, true)

  return () => {
    window.removeEventListener('keydown', noteRepeat, true)

    if (registered === advance) {
      registered = null
    }
  }
}

/** ⌘⇧S. False hands the chord on (no Inbox, or the open chat is not in it). */
export function settleOpenInboxChat(): boolean {
  if (!registered) {
    return false
  }

  // A held chord would settle one chat after another down the list: act on the first press only.
  if (keyRepeating) {
    return true
  }

  return registered.toggleSettleOpen()
}

/** ⌘Enter's follow-up, planned before the send (the send may change what follows the chat). */
export function planInboxSendAdvance(): (() => void) | null {
  return registered?.planSendAdvance() ?? null
}
