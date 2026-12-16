// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { $notifications } from '@/store/notifications'

import {
  $sessionTriage,
  INDEFINITE_SNOOZE_UNTIL,
  offerTriageUndo,
  releaseTriageOnSend,
  resetSessionTriageForTests,
  sessionTriageState,
  settleSessions,
  snoozePresets,
  snoozeSessions,
  undoLastTriage,
  unsettleSessions,
  unsnoozeSessions
} from './session-triage'

const NOW = Date.UTC(2026, 11, 10, 20, 0, 0)

/** ms → the seconds epoch session rows carry. */
const sec = (ms: number) => ms / 1000

afterEach(() => {
  resetSessionTriageForTests()
  $notifications.set([])
  vi.useRealTimers()
})

describe('sessionTriageState', () => {
  it('keeps a settled chat settled through anything it does on its own', () => {
    const entry = { settledAt: NOW }

    // A background job running, its result arriving (unread), a new automatic turn (a job
    // notification, a subagent completion, a /loop tick): none of it brings the chat back.
    for (const dot of [undefined, 'idle', 'unread', 'working', 'stalled', 'background', 'delegating', 'interrupted']) {
      expect(sessionTriageState(entry, { dot }, NOW + 600_000)).toBe('settled')
    }
  })

  it('brings a settled or snoozed chat back the moment it needs input', () => {
    expect(sessionTriageState({ settledAt: NOW }, { dot: 'needs-input' }, NOW)).toBeNull()
    expect(sessionTriageState({ snoozedUntil: NOW + 1000 }, { dot: 'needs-input' }, NOW)).toBeNull()
  })

  it('brings it back when a person sends from any surface after it was filed away (backend stamp)', () => {
    const entry = { settledAt: NOW }

    // An automatic wake (a background result, a PR-watch notice) never moves the stamp.
    expect(sessionTriageState(entry, { lastUserMessageAt: sec(NOW - 60_000) }, NOW + 3_600_000)).toBe('settled')
    // A backend that has the field but no send yet (null), or an older backend without it.
    expect(sessionTriageState(entry, { lastUserMessageAt: null }, NOW)).toBe('settled')
    expect(sessionTriageState(entry, {}, NOW)).toBe('settled')
    // A send from the TUI or a messaging app an hour later.
    expect(sessionTriageState(entry, { lastUserMessageAt: sec(NOW + 3_600_000) }, NOW + 3_600_000)).toBeNull()
    // Within the clock-skew grace of the settle, it stays put.
    expect(sessionTriageState(entry, { lastUserMessageAt: sec(NOW + 2_000) }, NOW + 3_000)).toBe('settled')

    const snoozed = { snoozedAt: NOW, snoozedUntil: NOW + 3_600_000 }
    expect(sessionTriageState(snoozed, { lastUserMessageAt: sec(NOW + 600_000) }, NOW + 600_000)).toBeNull()
  })

  it('brings it back when a run fails after it was filed away, not for an older failure', () => {
    expect(sessionTriageState({ settledAt: NOW }, { failedAt: NOW + 1 }, NOW + 2)).toBeNull()
    expect(sessionTriageState({ settledAt: NOW }, { failedAt: NOW - 1 }, NOW + 2)).toBe('settled')

    const snoozed = { snoozedAt: NOW, snoozedUntil: NOW + 3_600_000 }
    expect(sessionTriageState(snoozed, { failedAt: NOW + 1 }, NOW + 2)).toBeNull()
    expect(sessionTriageState(snoozed, { failedAt: NOW - 1 }, NOW + 2)).toBe('snoozed')
  })

  it('snoozes until the wake time, then returns', () => {
    const entry = { snoozedAt: NOW, snoozedUntil: NOW + 3_600_000 }

    expect(sessionTriageState(entry, { dot: 'working' }, NOW + 1000)).toBe('snoozed')
    expect(sessionTriageState(entry, {}, NOW + 3_600_000)).toBeNull()
    expect(sessionTriageState({ snoozedUntil: INDEFINITE_SNOOZE_UNTIL }, {}, NOW)).toBe('snoozed')
  })
})

describe('releaseTriageOnSend', () => {
  const key = (id: string, profile = 'default') => JSON.stringify(['', profile, id])

  it('does not release another connection or profile with the same stored id', () => {
    const local = key('a')
    const remote = JSON.stringify(['orgo', 'default', 'a'])
    const other = JSON.stringify(['orgo', 'work', 'a'])
    settleSessions([local, remote, other], NOW)
    releaseTriageOnSend(['runtime', 'a'], { connectionId: 'orgo', profile: 'default' })
    expect(Object.keys($sessionTriage.get())).toEqual([local, other])
  })

  it('a message you send ends the settle or snooze of that chat only', () => {
    settleSessions([key('a'), key('b')], NOW)
    snoozeSessions([key('c')], NOW + 3_600_000, NOW)

    releaseTriageOnSend(['runtime-1', 'a', null])
    releaseTriageOnSend([undefined, 'c'])

    expect(Object.keys($sessionTriage.get())).toEqual([key('b')])
  })

  it('matches the chat on any machine or profile it is keyed under, and ignores unknown ids', () => {
    settleSessions([key('a', 'work')], NOW)
    releaseTriageOnSend(['zzz'])
    expect(Object.keys($sessionTriage.get())).toEqual([key('a', 'work')])

    releaseTriageOnSend(['a'])
    expect($sessionTriage.get()).toEqual({})
  })
})

describe('triage writes', () => {
  it('settling clears a snooze and snoozing clears a settle: one chat, one place', () => {
    snoozeSessions(['a'], NOW + 1000, NOW)
    settleSessions(['a'], NOW)
    expect($sessionTriage.get().a).toEqual({ settledAt: NOW })

    snoozeSessions(['a'], NOW + 5000, NOW)
    expect($sessionTriage.get().a).toEqual({ snoozedAt: NOW, snoozedUntil: NOW + 5000 })
  })

  it('unsettle / unsnooze remove the entry entirely when nothing is left', () => {
    settleSessions(['a'], NOW)
    unsettleSessions(['a'])
    expect($sessionTriage.get()).toEqual({})

    snoozeSessions(['b'], NOW + 1000, NOW)
    unsnoozeSessions(['b'])
    expect($sessionTriage.get()).toEqual({})
  })
})

describe('undo', () => {
  const copy = { message: (count: number) => `Settled ${count}`, undoLabel: 'Undo' }

  it('stacks repeated actions into one toast and one undo restores them all', () => {
    const alsoRestore = vi.fn()

    offerTriageUndo({ ...copy, kind: 'settled', previous: settleSessions(['a'], NOW) })
    offerTriageUndo({ ...copy, alsoRestore, kind: 'settled', previous: settleSessions(['b'], NOW) })
    offerTriageUndo({ ...copy, kind: 'settled', previous: settleSessions(['c'], NOW) })

    expect($notifications.get()).toHaveLength(1)
    expect($notifications.get()[0]!.message).toBe('Settled 3')

    expect(undoLastTriage()).toBe(true)
    expect($sessionTriage.get()).toEqual({})
    expect(alsoRestore).toHaveBeenCalledOnce()
    expect(undoLastTriage()).toBe(false)
  })

  it('restores the exact prior state, including an earlier snooze', () => {
    snoozeSessions(['a'], NOW + 9000, NOW)
    offerTriageUndo({ ...copy, kind: 'settled', previous: settleSessions(['a'], NOW) })

    undoLastTriage()
    expect($sessionTriage.get().a).toEqual({ snoozedAt: NOW, snoozedUntil: NOW + 9000 })
  })

  it('closes after five seconds', () => {
    vi.useFakeTimers()
    offerTriageUndo({ ...copy, kind: 'settled', previous: settleSessions(['a'], NOW) })
    vi.advanceTimersByTime(5_001)

    expect(undoLastTriage()).toBe(false)
    expect($sessionTriage.get().a).toEqual({ settledAt: NOW })
  })
})

describe('snoozePresets', () => {
  it('offers 1h, 3h, tomorrow 9:00 and next Monday 9:00 (never today)', () => {
    // A Monday afternoon, local time.
    const monday = new Date(2026, 11, 7, 15, 30).getTime()
    const [hour, three, tomorrow, nextWeek] = snoozePresets(monday)

    expect(hour!.until - monday).toBe(3_600_000)
    expect(three!.until - monday).toBe(3 * 3_600_000)
    expect(new Date(tomorrow!.until)).toEqual(new Date(2026, 11, 8, 9, 0))
    expect(new Date(nextWeek!.until)).toEqual(new Date(2026, 11, 14, 9, 0))
  })
})
