// @vitest-environment jsdom
import { renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/hermes'
import { settleOpenInboxChat } from '@/store/inbox-advance'
import { $selectedStoredSessionId } from '@/store/session'
import { $sessionTiles } from '@/store/session-states'
import { resetSessionTriageForTests, settleSessions, snoozeSessions, unsettleSessions } from '@/store/session-triage'

import type { SessionTriageControls } from '../session-row-triage'
import { startSimplifiedAgentSession } from '../simplified-new-session-model'
import { sessionRowKey } from '../simplified-session-identity'

import { type AdvanceCard, newlyParkedKeys, useInboxAdvance } from './portal-inbox-advance'

vi.mock('../simplified-new-session-model', () => ({ startSimplifiedAgentSession: vi.fn() }))

const row = (id: string): SessionInfo => ({
  connection_id: 'local',
  ended_at: null,
  id,
  input_tokens: 0,
  is_active: false,
  last_active: 0,
  message_count: 1,
  model: null,
  output_tokens: 0,
  preview: null,
  profile: 'default',
  source: 'desktop',
  started_at: 0,
  title: id,
  tool_call_count: 0
})

function setup(ids: string[], { writesStore = false } = {}) {
  const opened: string[] = []
  const settled: string[] = []

  const cards: AdvanceCard[] = ids.map(id => ({
    bot: false,
    ids: () => [id],
    key: sessionRowKey(row(id)),
    open: () => opened.push(id),
    row: row(id)
  }))

  const triage: SessionTriageControls = {
    settle: chat => {
      settled.push(chat.id)

      if (writesStore) {
        settleSessions([sessionRowKey(chat)])
      }
    },
    snooze: chat => settled.push(chat.id),
    snoozedUntilOf: () => undefined,
    stateOf: () => null,
    unsettle: () => {},
    unsnooze: () => {}
  }

  const { result, unmount } = renderHook(() => useInboxAdvance(cards, [], triage))

  return { controls: result.current!, opened, settled, unmount }
}

describe('Inbox settle-and-advance: the chat view follows the Inbox (after T3)', () => {
  let cleanup: (() => void) | undefined

  afterEach(() => {
    cleanup?.()
    cleanup = undefined
    $selectedStoredSessionId.set(null)
    $sessionTiles.set([])
    resetSessionTriageForTests()
    vi.mocked(startSimplifiedAgentSession).mockClear()
  })

  it('settling the chat on screen opens the card below it', () => {
    const inbox = setup(['a', 'b', 'c'])
    cleanup = inbox.unmount
    $selectedStoredSessionId.set('b')

    inbox.controls.settle(row('b'))

    expect(inbox.settled).toEqual(['b'])
    expect(inbox.opened).toEqual(['c'])
  })

  it('wraps to the top from the last card, and starts a new chat when none is left', () => {
    const inbox = setup(['a', 'b'])
    cleanup = inbox.unmount
    $selectedStoredSessionId.set('b')
    inbox.controls.snooze(row('b'), Date.now() + 60_000)
    expect(inbox.opened).toEqual(['a'])

    const alone = setup(['solo'])
    $selectedStoredSessionId.set('solo')
    alone.controls.settle(row('solo'))
    alone.unmount()

    expect(alone.opened).toEqual([])
    expect(startSimplifiedAgentSession).toHaveBeenCalledWith({ connectionId: 'local', profile: 'default' })
  })

  it('settling a chat in the background never moves the view', () => {
    const inbox = setup(['a', 'b', 'c'])
    cleanup = inbox.unmount
    $selectedStoredSessionId.set('a')

    inbox.controls.settle(row('c'))

    expect(inbox.settled).toEqual(['c'])
    expect(inbox.opened).toEqual([])
  })

  it("closes the parked chat's tab", () => {
    const inbox = setup(['a', 'b'])
    cleanup = inbox.unmount
    $sessionTiles.set([{ storedSessionId: 'b' }])

    inbox.controls.settle(row('b'))

    expect($sessionTiles.get().map(tile => tile.storedSessionId)).not.toContain('b')
  })

  it('a settle from outside the card (merging the PR, Clean up, its agent) also opens the next card', () => {
    const inbox = setup(['a', 'b', 'c'])
    cleanup = inbox.unmount
    $selectedStoredSessionId.set('b')

    settleSessions([sessionRowKey(row('b'))])

    expect(inbox.opened).toEqual(['c'])
  })

  it('an outside settle or snooze of a chat in the background never moves the view', () => {
    const inbox = setup(['a', 'b', 'c'])
    cleanup = inbox.unmount
    $selectedStoredSessionId.set('a')

    settleSessions([sessionRowKey(row('c'))])
    snoozeSessions([sessionRowKey(row('b'))], Date.now() + 60_000)

    expect(inbox.opened).toEqual([])
  })

  it('a card Settle that writes the store advances once, not twice', () => {
    const inbox = setup(['a', 'b', 'c'], { writesStore: true })
    cleanup = inbox.unmount
    $selectedStoredSessionId.set('a')

    inbox.controls.settle(row('a'))

    expect(inbox.opened).toEqual(['b'])
  })

  it('⌘⇧S settles the chat on screen and moves on', () => {
    const inbox = setup(['a', 'b'])
    cleanup = inbox.unmount
    $selectedStoredSessionId.set('a')

    expect(settleOpenInboxChat()).toBe(true)
    expect(inbox.settled).toEqual(['a'])
    expect(inbox.opened).toEqual(['b'])
  })
})

describe('newlyParkedKeys', () => {
  it('counts new settles and snoozes, not a rebased settle time or an undo', () => {
    const settledAt = 1_000

    expect([...newlyParkedKeys({}, { a: { settledAt }, b: { snoozedUntil: 5 } })]).toEqual(['a', 'b'])
    expect(newlyParkedKeys({ a: { settledAt } }, { a: { settledAt: settledAt + 50 } }).size).toBe(0)
    expect(newlyParkedKeys({ a: { settledAt } }, {}).size).toBe(0)
    expect([...newlyParkedKeys({ a: { snoozedUntil: 5 } }, { a: { snoozedUntil: 9 } })]).toEqual(['a'])
  })

  it('an undo after an outside settle does not bounce the view again', () => {
    const before = { a: { settledAt: 1 } }

    unsettleSessions(['a'])
    expect(newlyParkedKeys(before, {}).size).toBe(0)
  })
})
