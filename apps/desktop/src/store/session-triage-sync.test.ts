// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import { nextDeltaFenceTick } from '@/store/delta-refresh-watermarks'
import { deferred } from '@/test/deferred'
import type { SessionInfo } from '@/types/hermes'

import {
  $sessionTriage,
  INDEFINITE_SNOOZE_UNTIL,
  offerTriageUndo,
  resetSessionTriageForTests,
  settleSessions,
  snoozeSessions,
  undoLastTriage,
  unsettleSessions
} from './session-triage'
import {
  $triageSyncedKeys,
  configureSessionTriageSyncForTests,
  hydrateSessionTriage,
  resetSessionTriageSyncForTests,
  type TriageWire
} from './session-triage-sync'

const NOW = Date.UTC(2026, 11, 10, 20, 0, 0)

function row(id: string, fields: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    last_active: NOW / 1000,
    message_count: 1,
    preview: null,
    profile: 'default',
    source: 'gui',
    started_at: NOW / 1000 - 600,
    title: id,
    ...fields
  } as SessionInfo
}

/** A row from a backend that owns triage: the fields are present, null when unset. */
const backendRow = (id: string, fields: Partial<SessionInfo> = {}) =>
  row(id, { settled_at: null, settled_through_run: false, snoozed_at: null, snoozed_until: null, ...fields })

const flush = () => new Promise(resolve => setTimeout(resolve, 0))

let writes: Array<{ id: string; triage: TriageWire }>
let failures: unknown[]
let fail = false

beforeEach(() => {
  writes = []
  failures = []
  fail = false
  configureSessionTriageSyncForTests({
    onFailed: error => failures.push(error),
    write: async (ref, triage) => {
      writes.push({ id: ref.id, triage })

      if (fail) {
        throw new Error('revision_conflict')
      }
    }
  })
})

afterEach(() => {
  resetSessionTriageSyncForTests()
  resetSessionTriageForTests()
  vi.useRealTimers()
})

describe('backend-owned triage', () => {
  it('hydrates the cache from session rows, including a settle made elsewhere', () => {
    const settledElsewhere = backendRow('a', { settled_at: NOW / 1000, settled_through_run: true })
    const snoozed = backendRow('b', { snoozed_at: NOW / 1000, snoozed_until: INDEFINITE_SNOOZE_UNTIL / 1000 })
    hydrateSessionTriage([settledElsewhere, snoozed, backendRow('c')])

    expect($sessionTriage.get()).toEqual({
      [sessionRowKey(settledElsewhere)]: { settledAt: NOW },
      [sessionRowKey(snoozed)]: { snoozedAt: NOW, snoozedUntil: INDEFINITE_SNOOZE_UNTIL }
    })
    expect(writes).toEqual([])
  })

  it('writes settle, snooze and unsettle through to the backend in seconds', async () => {
    const r = backendRow('a')
    hydrateSessionTriage([r])
    const key = sessionRowKey(r)

    settleSessions([key], NOW)
    snoozeSessions([key], NOW + 3_600_000, NOW)
    unsettleSessions([key])
    await flush()

    expect(writes).toEqual([
      {
        id: 'a',
        triage: { settled_at: NOW / 1000, settled_through_run: false, snoozed_at: null, snoozed_until: null }
      },
      {
        id: 'a',
        triage: {
          settled_at: null,
          settled_through_run: false,
          snoozed_at: NOW / 1000,
          snoozed_until: NOW / 1000 + 3600
        }
      }
    ])
    // Unsettling a snoozed chat changes nothing the backend holds, so nothing more is sent.
  })

  it('undo writes the restored state back too', async () => {
    const r = backendRow('a')
    hydrateSessionTriage([r])
    const key = sessionRowKey(r)
    offerTriageUndo({
      kind: 'settled',
      message: () => 'Settled',
      previous: settleSessions([key], NOW),
      undoLabel: 'Undo'
    })
    expect(undoLastTriage()).toBe(true)
    await flush()

    expect(writes.map(w => w.triage.settled_at)).toEqual([NOW / 1000, null])
    expect($sessionTriage.get()[key]).toBeUndefined()
  })

  it('rolls a failed write back visibly', async () => {
    const r = backendRow('a')
    hydrateSessionTriage([r])
    fail = true
    settleSessions([sessionRowKey(r)], NOW)
    expect($sessionTriage.get()[sessionRowKey(r)]).toEqual({ settledAt: NOW })
    await flush()
    await flush()

    expect($sessionTriage.get()[sessionRowKey(r)]).toBeUndefined()
    expect(failures).toHaveLength(1)
  })

  it('rejects pre-write pages even after a confirming delta, but accepts a later remote clear', async () => {
    const r = backendRow('a')
    const key = sessionRowKey(r)
    hydrateSessionTriage([r])
    const stale = nextDeltaFenceTick()
    settleSessions([key], NOW)
    await flush()
    hydrateSessionTriage([backendRow('a')], stale)
    expect($sessionTriage.get()[key]).toEqual({ settledAt: NOW })
    hydrateSessionTriage([backendRow('a', { settled_at: NOW / 1000 })])
    hydrateSessionTriage([backendRow('a')], stale)
    expect($sessionTriage.get()[key]).toEqual({ settledAt: NOW })
    hydrateSessionTriage([backendRow('a')])
    expect($sessionTriage.get()[key]).toBeUndefined()
  })

  it('an older failed write cannot remove the fence protecting a queued re-settle', async () => {
    const first = deferred()
    const second = deferred()
    const write = vi.fn().mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    configureSessionTriageSyncForTests({ write, onFailed: error => failures.push(error) })
    const r = backendRow('a', { settled_at: (NOW - 1000) / 1000 })
    const key = sessionRowKey(r)
    hydrateSessionTriage([r])
    settleSessions([key], NOW)
    settleSessions([key], NOW + 1)
    await flush()
    first.reject(new Error('revision_conflict'))
    await flush()
    hydrateSessionTriage([r])
    second.resolve()
    await flush()
    expect(write).toHaveBeenCalledTimes(2)
    expect($sessionTriage.get()[key]).toEqual({ settledAt: NOW + 1 })
  })

  it('migrates a local entry the backend never saw, once', async () => {
    const r = backendRow('a')
    const key = sessionRowKey(r)
    $sessionTriage.set({ [key]: { settledAt: NOW - 86_400_000 } })

    hydrateSessionTriage([r])
    await flush()
    expect(writes).toEqual([
      {
        id: 'a',
        triage: {
          settled_at: (NOW - 86_400_000) / 1000,
          settled_through_run: false,
          snoozed_at: null,
          snoozed_until: null
        }
      }
    ])
    expect($triageSyncedKeys.get()).toContain(key)
    // Later the backend says it is unsettled (another device): adopted, not migrated again.
    hydrateSessionTriage([backendRow('a', { settled_at: (NOW - 86_400_000) / 1000 })])
    hydrateSessionTriage([backendRow('a')])
    await flush()
    expect(writes).toHaveLength(1)
    expect($sessionTriage.get()[key]).toBeUndefined()
  })
})

describe('older backend without the fields', () => {
  it('keeps triage in localStorage alone and never writes', async () => {
    const legacy = row('old')
    const key = sessionRowKey(legacy)
    hydrateSessionTriage([legacy])
    settleSessions([key], NOW)
    await flush()

    expect(writes).toEqual([])
    expect($sessionTriage.get()[key]).toEqual({ settledAt: NOW })
    // A refresh of the same old-backend row leaves the local entry alone.
    hydrateSessionTriage([legacy])
    expect($sessionTriage.get()[key]).toEqual({ settledAt: NOW })
    expect(localStorage.getItem('hermes.desktop.sessionTriage')).toContain(String(NOW))
  })
})
