// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createClientSessionState } from '@/lib/chat-runtime'
import { $messages, $selectedStoredSessionId } from '@/store/session'
import { $sessionStates } from '@/store/session-states'

import {
  KEEP_ALIVE_THREAD_POOL_LIMIT,
  type KeepAliveRuntimeBoundaryProps,
  PrimaryKeepAliveThreadPool,
  pruneKeepAlivePool,
  stableKeepAliveSlots,
  touchKeepAlivePool
} from './keep-alive-thread-pool'

describe('opening a cold slot', () => {
  afterEach(() => {
    cleanup()
    $selectedStoredSessionId.set(null)
    $messages.set([])
    $sessionStates.set({})
    vi.useRealTimers()
  })

  function pool(id: string, Boundary: React.ComponentType<KeepAliveRuntimeBoundaryProps>) {
    return (
      <PrimaryKeepAliveThreadPool
        activeGatewayProfile="default"
        activeStoredSessionId={id}
        Boundary={Boundary}
        gateway={null}
        haltRun={vi.fn()}
        onEdit={vi.fn()}
        onReload={vi.fn()}
        onThreadMessagesChange={vi.fn()}
        resumeExhausted={false}
        routedHasHistory
        showChatBar={false}
      />
    )
  }

  it('keeps the first paint mounted when switching away before the runtime binds', () => {
    const Boundary = () => <div data-testid="repository" />
    $selectedStoredSessionId.set('first')
    $messages.set([{ id: 'tail', role: 'user', parts: [{ type: 'text', text: 'first' }] }])
    const messages = $messages.get()
    const { getByTestId, rerender } = render(pool('first', Boundary))
    const repository = getByTestId('repository')
    rerender(pool('second', Boundary))
    act(() => {
      $selectedStoredSessionId.set('second')
      $messages.set([])
    })
    expect(repository.isConnected).toBe(true)
    expect(repository.closest('[data-pane-hidden]')).not.toBeNull()
    act(() => {
      $sessionStates.set({ runtime: { ...createClientSessionState('first'), messages } })
    })
    rerender(pool('first', Boundary))
    expect(getByTestId('repository')).toBe(repository)
    expect(repository.closest('[data-pane-hidden]')).toBeNull()
    act(() => {
      $sessionStates.set({})
    })
    expect(repository.isConnected).toBe(false)
  })

  it('starts the runtime with the cached transcript, not a throwaway empty repository', () => {
    vi.useFakeTimers()
    const Boundary = vi.fn(() => null)
    const { container } = render(pool('target', Boundary))

    expect(Boundary).not.toHaveBeenCalled()
    const spinner = () => container.querySelector('[data-slot="centered-thread-spinner"]')
    expect(spinner()).toBeNull()
    act(() => {
      vi.advanceTimersByTime(200)
    })
    expect(spinner()).not.toBeNull()
    act(() => {
      $selectedStoredSessionId.set('target')
      $messages.set([{ id: 'tail', role: 'user', parts: [{ type: 'text', text: 'cached' }] }])
    })
    expect(spinner()).toBeNull()
    expect(Boundary).toHaveBeenCalledTimes(1)
  })
})

describe('keep-alive thread pool LRU rules', () => {
  it('promotes revisited sessions to MRU and evicts oldest beyond limit', () => {
    let pool: string[] = []

    for (let i = 1; i <= KEEP_ALIVE_THREAD_POOL_LIMIT + 2; i += 1) {
      pool = touchKeepAlivePool(pool, `s${i}`)
    }

    expect(pool).toHaveLength(KEEP_ALIVE_THREAD_POOL_LIMIT)
    expect(pool[0]).toBe('s3')
    expect(pool.at(-1)).toBe(`s${KEEP_ALIVE_THREAD_POOL_LIMIT + 2}`)

    // Revisiting s3 promotes it to MRU without changing pool size.
    pool = touchKeepAlivePool(pool, 's3')
    expect(pool).toHaveLength(KEEP_ALIVE_THREAD_POOL_LIMIT)
    expect(pool.at(-1)).toBe('s3')
    expect(pool[0]).toBe('s4')

    // Re-touching the current MRU returns the same array reference (no render churn).
    expect(touchKeepAlivePool(pool, 's3')).toBe(pool)
  })

  it('prunes deleted and tile-promoted sessions while preserving reference when nothing changed', () => {
    const pool = ['s1', 's2', 's3']

    expect(pruneKeepAlivePool(pool, new Set(), new Set())).toBe(pool)
    expect(pruneKeepAlivePool(pool, new Set(['s2']), new Set(['s3']))).toEqual(['s1'])
  })

  it('keeps slot render order stable across switches so React never moves a transcript', () => {
    let pool = ['s1', 's2', 's3']
    let slots = stableKeepAliveSlots([], pool)

    // Revisiting s1 makes it MRU, but its slot stays where it is in the DOM.
    pool = touchKeepAlivePool(pool, 's1')
    expect(pool).toEqual(['s2', 's3', 's1'])
    const afterRevisit = stableKeepAliveSlots(slots, pool)
    expect(afterRevisit).toBe(slots)

    // A new chat appends; an evicted one drops out without moving the rest.
    pool = touchKeepAlivePool(pool, 's4', 3)
    slots = stableKeepAliveSlots(afterRevisit, pool)
    expect(slots).toEqual(['s1', 's3', 's4'])
  })

  it('never evicts a chat with a running turn, and does not count it toward the limit', () => {
    const running = new Set(['s1'])
    let pool = ['s1', 's2', 's3']

    // s1 is working, so three idle chats still fit beside it.
    pool = touchKeepAlivePool(pool, 's4', 3, running)
    expect(pool).toEqual(['s1', 's2', 's3', 's4'])

    // s1 is the oldest, but the oldest idle chat (s2) goes instead.
    pool = touchKeepAlivePool(pool, 's5', 3, running)
    expect(pool).toEqual(['s1', 's3', 's4', 's5'])

    // Once it stops, the next switch trims the pool back to the limit.
    pool = touchKeepAlivePool(pool, 's6', 3)
    expect(pool).toEqual(['s4', 's5', 's6'])
  })
})
