import { $findInPage, openFindBar } from '@/store/find-in-page'
import { $focusedStoredSessionId } from '@/store/session-focus'

/**
 * Find in chat (after T3's "Find in thread"): open the chat, then the find bar (⌘F) over it.
 *
 * The bar closes itself whenever the route changes (components/find-bar.tsx), so it may only
 * open once the chat is in front AND the route has stopped moving. A menu that closes also hands
 * focus back to its row a moment later, so the bar's input is focused again if that took it.
 */

/** Frames the route must hold still before the bar opens over a chat that was just opened. */
export const STABLE_FRAMES = 3
/** Give up when the chat never comes to the front (it failed to open, or the user moved on). */
export const FIND_WAIT_MS = 4_000
/** When the closing menu's focus hand-back is over. */
export const REFOCUS_AFTER_MS = 250

export interface FindInChatDeps {
  /** Is this chat the one in front? */
  shown: () => boolean
  /** Something that changes whenever the route does (the location hash). */
  route: () => string
  open: () => void
  openBar: () => void
  /** Is the bar open with its input focused? */
  barFocused: () => boolean
  frame: (callback: () => void) => void
  later: (callback: () => void, ms: number) => void
  now: () => number
}

/** Pure scheduling: open the chat unless it's in front, wait for it, then open the bar. */
export function runFindInChat(deps: FindInChatDeps): void {
  const reveal = () => {
    deps.openBar()
    // The menu's focus hand-back lands after it closes: take the input back once if it did.
    deps.later(() => {
      if (!deps.barFocused()) {
        deps.openBar()
      }
    }, REFOCUS_AFTER_MS)
  }

  if (deps.shown()) {
    reveal()

    return
  }

  const deadline = deps.now() + FIND_WAIT_MS
  let route = deps.route()
  let still = 0

  const tick = () => {
    const next = deps.route()

    still = next === route ? still + 1 : 0
    route = next

    if (deps.shown() && still >= STABLE_FRAMES) {
      reveal()
    } else if (deps.now() < deadline) {
      deps.frame(tick)
    }
  }

  deps.open()
  deps.frame(tick)
}

function findInputFocused(): boolean {
  const active = document.activeElement

  return $findInPage.get().active && Boolean(active?.closest('[data-slot="find-bar"]'))
}

/** Find in `sessionId`, opening it with `open` first when another chat is in front. */
export function findInChat(sessionId: string, open: () => void): void {
  runFindInChat({
    barFocused: findInputFocused,
    // A timer, not requestAnimationFrame: frames stop in a hidden window, and the wait is about
    // the route settling, not painting.
    frame: callback => void window.setTimeout(callback, 16),
    later: (callback, ms) => void window.setTimeout(callback, ms),
    now: Date.now,
    open,
    openBar: openFindBar,
    route: () => window.location.hash,
    shown: () => $focusedStoredSessionId.get() === sessionId
  })
}
