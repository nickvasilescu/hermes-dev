import { atom } from 'nanostores'

import { isMacPlatform } from '@/lib/platform'

/**
 * ⌘1…⌘9 in the Inbox view (after T3 Code's thread jumps): the Inbox registers its cards' openers in
 * the order it shows them, and the shortcut opens the Nth. Holding ⌘ for a moment shows each card's
 * number; letting go hides them.
 */
let targets: null | ReadonlyArray<() => void> = null

/** The Inbox's cards as shown, or null while the Inbox is not on screen. */
export function setInboxJumpTargets(next: null | ReadonlyArray<() => void>) {
  targets = next
}

export function inboxJumpActive(): boolean {
  return targets !== null
}

/** Opens card `slot` (1-based). False when the Inbox is not showing, so the chord passes through. */
export function jumpToInboxCard(slot: number): boolean {
  if (!targets) {
    return false
  }

  targets[slot - 1]?.()

  return true
}

/** T3 waits this long before showing the numbers, so a quick ⌘N never flashes them. */
export const INBOX_JUMP_HINT_DELAY_MS = 200

export const $inboxJumpHints = atom(false)

const isJumpModifier = (event: KeyboardEvent) => (isMacPlatform() ? event.key === 'Meta' : event.key === 'Control')

/** Watches the jump modifier while the Inbox is mounted; answers the cleanup. */
export function watchInboxJumpHints(): () => void {
  let timer: number | undefined

  const hide = () => {
    window.clearTimeout(timer)
    timer = undefined
    $inboxJumpHints.set(false)
  }

  const down = (event: KeyboardEvent) => {
    if (isJumpModifier(event) && !event.repeat && timer === undefined) {
      timer = window.setTimeout(() => $inboxJumpHints.set(true), INBOX_JUMP_HINT_DELAY_MS)
    } else if (!isJumpModifier(event) && !/^[1-9]$/.test(event.key)) {
      // Any other chord (⌘C, ⌘K…) is not a jump: keep the numbers out of its way.
      hide()
    }
  }

  const up = (event: KeyboardEvent) => {
    if (isJumpModifier(event)) {
      hide()
    }
  }

  window.addEventListener('keydown', down, true)
  window.addEventListener('keyup', up, true)
  window.addEventListener('blur', hide)

  return () => {
    hide()
    window.removeEventListener('keydown', down, true)
    window.removeEventListener('keyup', up, true)
    window.removeEventListener('blur', hide)
  }
}
