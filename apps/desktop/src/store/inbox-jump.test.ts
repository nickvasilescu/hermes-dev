// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { defaultBindings, KEYBIND_ACTIONS, keybindAction } from '@/lib/keybinds/actions'

import {
  $inboxJumpHints,
  INBOX_JUMP_HINT_DELAY_MS,
  jumpToInboxCard,
  setInboxJumpTargets,
  watchInboxJumpHints
} from './inbox-jump'

describe('Inbox ⌘1…⌘9 (after T3 thread jumps)', () => {
  afterEach(() => {
    setInboxJumpTargets(null)
    vi.useRealTimers()
  })

  it('opens the Nth card as shown, and declines while the Inbox is not on screen', () => {
    const opened: number[] = []
    expect(jumpToInboxCard(1)).toBe(false)

    setInboxJumpTargets([() => opened.push(1), () => opened.push(2)])

    expect(jumpToInboxCard(2)).toBe(true)
    expect(jumpToInboxCard(7)).toBe(true)
    expect(opened).toEqual([2])
  })

  it('claims ⌘N ahead of tabs and profiles, and passes through to them outside the Inbox', () => {
    const ids = KEYBIND_ACTIONS.map(action => action.id)

    expect(keybindAction('inbox.jump.1')?.passthrough).toBe(true)
    expect(keybindAction('inbox.tabSlot.1')?.passthrough).toBe(true)
    expect(ids.indexOf('inbox.jump.1')).toBeLessThan(ids.indexOf('view.tabSlot.1'))
    expect(ids.indexOf('inbox.tabSlot.1')).toBeLessThan(ids.indexOf('session.slot.1'))
    expect(defaultBindings()['inbox.jump.3']).toEqual(defaultBindings()['view.tabSlot.3'])
    // ⌃N takes the tab slots in the Inbox on macOS; elsewhere ⌃N is ⌘N's own chord, so it is unbound.
    expect(defaultBindings()['inbox.tabSlot.3']).toEqual(
      navigator.platform.toLowerCase().includes('mac') ? defaultBindings()['session.slot.3'] : []
    )
  })

  it('shows the numbers only after the modifier is held a moment, and hides them on release', () => {
    vi.useFakeTimers()
    const stop = watchInboxJumpHints()
    const modifier = navigator.platform.toLowerCase().includes('mac') ? 'Meta' : 'Control'

    window.dispatchEvent(new KeyboardEvent('keydown', { key: modifier }))
    vi.advanceTimersByTime(INBOX_JUMP_HINT_DELAY_MS - 1)
    expect($inboxJumpHints.get()).toBe(false)
    vi.advanceTimersByTime(1)
    expect($inboxJumpHints.get()).toBe(true)

    window.dispatchEvent(new KeyboardEvent('keyup', { key: modifier }))
    expect($inboxJumpHints.get()).toBe(false)
    stop()
  })
})
