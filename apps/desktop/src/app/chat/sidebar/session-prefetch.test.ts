// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HermesApi from '@/hermes'

const { getLatestSessionMessages } = vi.hoisted(() => ({
  getLatestSessionMessages: vi.fn(async () => ({ messages: [], session_id: 's1' }))
}))

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<typeof HermesApi>()),
  getLatestSessionMessages
}))

import { $selectedStoredSessionId } from '@/store/session'
import { $sessionStates } from '@/store/session-states'
import { clearTranscriptTails, loadTranscriptTail } from '@/store/transcript-tail-cache'

import {
  _resetSessionPrefetchForTests,
  cancelHoverPrefetch,
  HOVER_PREFETCH_DELAY_MS,
  prefetchSessionOnIntent,
  scheduleHoverPrefetch
} from './session-prefetch'

describe('session hover & pointerdown prefetch', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    getLatestSessionMessages.mockClear()
    _resetSessionPrefetchForTests()
    $selectedStoredSessionId.set(null)
    $sessionStates.set({})
  })

  afterEach(() => {
    cancelHoverPrefetch()
    vi.useRealTimers()
  })

  it('seeds coalesced transcript fetch on pointerdown and respects cooldown', () => {
    const row = { connection_id: 'local', id: 's1', profile: 'default' }

    expect(prefetchSessionOnIntent(row, 1000)).toBe(true)
    expect(getLatestSessionMessages).toHaveBeenCalledTimes(1)
    expect(getLatestSessionMessages).toHaveBeenCalledWith('s1', { connectionId: 'local', profile: 'default' }, { handoff: 'seed' })

    // Cooldown suppresses immediate repeat press/hover.
    expect(prefetchSessionOnIntent(row, 2000)).toBe(false)
    expect(getLatestSessionMessages).toHaveBeenCalledTimes(1)

    // After cooldown expires, prefetch runs again.
    expect(prefetchSessionOnIntent(row, 5000)).toBe(true)
    expect(getLatestSessionMessages).toHaveBeenCalledTimes(2)
  })

  it('skips selected, provisional, and already-warm sessions', () => {
    expect(prefetchSessionOnIntent({ id: 'draft', provisional: true })).toBe(false)

    $selectedStoredSessionId.set('s-active')
    expect(prefetchSessionOnIntent({ id: 's-active' })).toBe(false)

    $sessionStates.set({
      'rt-1': { messages: [{ id: 'm1', parts: [], role: 'user' }], storedSessionId: 's-warm' } as never
    })
    expect(prefetchSessionOnIntent({ id: 's-warm' })).toBe(false)
    expect(getLatestSessionMessages).not.toHaveBeenCalled()
  })

  it('decodes the scoped disk tail on intent so click needs no second storage read', () => {
    const scope = { connectionId: 'local', profile: 'work' }
    const key = 'hermes.transcript-tail.v2:["local","work","from-disk"]'
    const messages = [{ id: 'm', role: 'assistant', parts: [{ type: 'text', text: 'ready' }] }]
    window.localStorage.setItem(key, JSON.stringify({ messages }))

    try {
      prefetchSessionOnIntent({ id: 'from-disk', connection_id: 'local', profile: 'work' })
      window.localStorage.removeItem(key)
      expect(loadTranscriptTail('from-disk', scope)).toEqual(messages)
      expect(loadTranscriptTail('from-disk', 'default')).toBeNull()
    } finally {
      clearTranscriptTails()
      window.localStorage.removeItem(key)
    }
  })

  it('debounces hover prefetch and cancels when cursor leaves early', () => {
    const row = { id: 's-hover', profile: 'default' }
    scheduleHoverPrefetch(row)
    vi.advanceTimersByTime(HOVER_PREFETCH_DELAY_MS - 10)
    cancelHoverPrefetch()
    vi.advanceTimersByTime(200)
    expect(getLatestSessionMessages).not.toHaveBeenCalled()

    scheduleHoverPrefetch(row)
    vi.advanceTimersByTime(HOVER_PREFETCH_DELAY_MS)
    expect(getLatestSessionMessages).toHaveBeenCalledTimes(1)
  })
})
