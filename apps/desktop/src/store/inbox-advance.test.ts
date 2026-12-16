// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'

import { defaultBindings, KEYBIND_ACTIONS, keybindAction } from '@/lib/keybinds/actions'

import { nextInboxKey, planInboxSendAdvance, registerInboxAdvance, settleOpenInboxChat } from './inbox-advance'

describe('Inbox settle-and-advance (after T3 settleAndAdvance)', () => {
  let stop: (() => void) | undefined

  afterEach(() => {
    stop?.()
    stop = undefined
  })

  it('picks the card below, wrapping to the top unless told not to', () => {
    const order = ['a', 'b', 'c']

    expect(nextInboxKey(order, 'a')).toBe('b')
    expect(nextInboxKey(order, 'c')).toBe('a')
    expect(nextInboxKey(order, 'c', false)).toBeNull()
    expect(nextInboxKey(['a'], 'a')).toBeNull()
    expect(nextInboxKey(order, 'gone')).toBeNull()
  })

  it('declines ⌘⇧S and ⌘Enter while no Inbox is mounted', () => {
    expect(settleOpenInboxChat()).toBe(false)
    expect(planInboxSendAdvance()).toBeNull()
  })

  it('settles once per press: a held chord does not walk down the list', () => {
    let settled = 0
    stop = registerInboxAdvance({ planSendAdvance: () => null, toggleSettleOpen: () => ++settled > 0 })

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'S', metaKey: true, shiftKey: true }))
    expect(settleOpenInboxChat()).toBe(true)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'S', metaKey: true, repeat: true, shiftKey: true }))
    expect(settleOpenInboxChat()).toBe(true)

    expect(settled).toBe(1)
  })

  it('claims ⌘⇧S ahead of the status bar toggle, which it falls through to outside the Inbox', () => {
    const ids = KEYBIND_ACTIONS.map(action => action.id)

    expect(keybindAction('inbox.settle')?.passthrough).toBe(true)
    expect(ids.indexOf('inbox.settle')).toBeLessThan(ids.indexOf('view.toggleStatusbar'))
    expect(defaultBindings()['inbox.settle']).toEqual(defaultBindings()['view.toggleStatusbar'])
  })
})
