/**
 * Keep the Settle/Snooze cache (`$sessionTriage`, store/session-triage.ts) in step with the backend.
 *
 * A backend whose session rows carry `settled_at` owns triage (sessions.settled_at /
 * settled_through_run / snoozed_until / snoozed_at in state.db, lineage-wide). For those rows:
 *
 * - Hydrate: the row's values replace the local entry, so a settle made on another device, or the
 *   gateway's own auto-settle when a linked PR merges (gateway/pr_watch.py), shows here.
 * - Write through: every local settle, snooze, unsettle, wake and undo PATCHes the row
 *   (`setSessionTriageRemote`). The change shows at once; a failed write puts the previous entry
 *   back and says so. Only fresh reads started after that write may supersede it; republishing
 *   cached rows (unread, title, reconnect snapshots) is not a backend read.
 * - Migrate: a local entry the backend has never seen (a settle made before the backend had these
 *   fields) is written to it once. Keys known to the backend are remembered, so a later empty row
 *   means "cleared elsewhere", not "never migrated".
 *
 * Rows without the fields (an older backend) are never written: localStorage stays the only copy.
 */

import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import { persistentAtom } from '@/lib/persisted'
import { nextDeltaFenceTick } from '@/store/delta-refresh-watermarks'
import type { SessionInfo } from '@/types/hermes'

import {
  $sessionTriage,
  adoptSessionTriage,
  onSessionTriageWrite,
  type SessionTriageEntry,
  type SessionTriageRecord
} from './session-triage'

const SYNCED_KEYS_CAP = 5_000

export interface TriageWire {
  settled_at: null | number
  settled_through_run: boolean
  snoozed_until: null | number
  snoozed_at: null | number
}

interface TriageRowRef {
  id: string
  profile: null | string | undefined
  connectionId: null | string | undefined
}

export type TriageRemoteWrite = (ref: TriageRowRef, triage: TriageWire) => Promise<unknown>

/** Keys whose triage the backend has (had) a value for: an empty row then means cleared. */
export const $triageSyncedKeys = persistentAtom<string[]>('hermes.desktop.sessionTriageSynced', [], {
  decode: raw => {
    const parsed: unknown = JSON.parse(raw)

    return Array.isArray(parsed) ? parsed.filter((key): key is string => typeof key === 'string') : []
  },
  encode: value => (value.length ? JSON.stringify(value) : null)
})

const rowRefs = new Map<string, TriageRowRef>()
const watermarks = new Map<string, number>()
const chains = new Map<string, Promise<unknown>>()

let remoteWrite: TriageRemoteWrite = defaultRemoteWrite
let onWriteFailed: (error: unknown) => void = defaultWriteFailed

/** Whether this row's backend owns triage (its rows carry the fields, `null` when unset). */
export const backendOwnsTriage = (row: SessionInfo) => row.settled_at !== undefined

const seconds = (ms: number | undefined) => (ms === undefined ? null : ms / 1000)
const millis = (s: null | number | undefined) => (typeof s === 'number' && Number.isFinite(s) ? s * 1000 : undefined)

export function entryToWire(entry: SessionTriageEntry | undefined): TriageWire {
  const snoozed = entry?.snoozedUntil !== undefined

  return {
    settled_at: seconds(entry?.settledAt),
    // A settle holds through every run now, so there is nothing to carry; the column stays for
    // backends that still send it.
    settled_through_run: false,
    snoozed_at: snoozed ? seconds(entry?.snoozedAt) : null,
    snoozed_until: seconds(entry?.snoozedUntil)
  }
}

/** The entry a backend row describes; undefined when it is untriaged. */
export function rowTriageEntry(row: SessionInfo): SessionTriageEntry | undefined {
  const settledAt = millis(row.settled_at)
  const snoozedUntil = millis(row.snoozed_until)

  if (settledAt === undefined && snoozedUntil === undefined) {
    return undefined
  }

  return {
    ...(settledAt !== undefined && { settledAt }),
    ...(snoozedUntil !== undefined && { snoozedAt: millis(row.snoozed_at), snoozedUntil })
  }
}

const sameWire = (a: TriageWire, b: TriageWire) =>
  a.settled_at === b.settled_at &&
  a.snoozed_until === b.snoozed_until &&
  (a.snoozed_until === null || a.snoozed_at === b.snoozed_at)

function markSynced(key: string) {
  const keys = $triageSyncedKeys.get()

  if (!keys.includes(key)) {
    $triageSyncedKeys.set([...keys, key].slice(-SYNCED_KEYS_CAP))
  }
}

function writeKey(key: string, previous: SessionTriageEntry | undefined) {
  const ref = rowRefs.get(key)

  if (!ref) {
    return // not a backend-owned row: localStorage alone
  }

  const wire = entryToWire($sessionTriage.get()[key])
  const run = async () => {
    try {
      await remoteWrite(ref, wire)
      markSynced(key)
    } catch (error) {
      if (chains.get(key) === next && sameWire(entryToWire($sessionTriage.get()[key]), wire)) {
        adoptSessionTriage({ [key]: previous })
        onWriteFailed(error)
      }
    } finally {
      if (chains.get(key) === next) {
        watermarks.set(key, nextDeltaFenceTick())
        chains.delete(key)
      }
    }
  }

  // Serialize per chat. Only the last queued intent owns rollback and release.
  const next: Promise<void> = (chains.get(key) ?? Promise.resolve()).then(run, run)
  chains.set(key, next)
}

function onLocalWrite(keys: readonly string[], previous: SessionTriageRecord) {
  for (const key of keys) {
    const before = previous[key]
    const was = before && (before.settledAt !== undefined || before.snoozedUntil !== undefined) ? before : undefined

    if (!sameWire(entryToWire(was), entryToWire($sessionTriage.get()[key]))) {
      writeKey(key, was)
    }
  }
}

/** Read the loaded rows: remember which chats the backend owns, adopt its values, migrate once. */
export function hydrateSessionTriage(rows: readonly SessionInfo[], startedAt = nextDeltaFenceTick()) {
  const local = $sessionTriage.get()
  const synced = new Set($triageSyncedKeys.get())
  const adopt: Record<string, SessionTriageEntry | undefined> = {}
  const migrate: string[] = []

  for (const row of rows) {
    if (row.provisional || !backendOwnsTriage(row)) {
      continue
    }

    const key = sessionRowKey(row)
    rowRefs.set(key, { connectionId: row.connection_id, id: row.id, profile: row.profile })
    const remote = rowTriageEntry(row)
    const wire = entryToWire(remote)

    if (chains.has(key) || startedAt < (watermarks.get(key) ?? 0)) {
      continue
    }
    watermarks.set(key, startedAt)

    if (remote) {
      synced.add(key)
    }

    if (!remote && local[key] && !synced.has(key)) {
      migrate.push(key)
    } else if (!sameWire(wire, entryToWire(local[key]))) {
      adopt[key] = remote
    }
  }

  if (Object.keys(adopt).length) {
    adoptSessionTriage(adopt)
  }

  const known = [...synced].slice(-SYNCED_KEYS_CAP)

  if (known.length !== $triageSyncedKeys.get().length) {
    $triageSyncedKeys.set(known)
  }

  for (const key of migrate) {
    writeKey(key, undefined)
  }
}

async function defaultRemoteWrite(ref: TriageRowRef, triage: TriageWire): Promise<unknown> {
  const { setSessionTriageRemote } = await import('@/api/sessions')
  const connectionId = ref.connectionId?.trim()
  const profile = ref.profile?.trim() || 'default'

  return setSessionTriageRemote(ref.id, triage, connectionId ? { connectionId, profile } : profile)
}

function defaultWriteFailed(error: unknown) {
  void import('@/store/notifications').then(({ notifyError }) =>
    notifyError(error, "Couldn't save that settle or snooze; it was put back.")
  )
}

/** The list and delta commit sites supply fresh rows, never the merged display cache. */
export function watchSessionTriage() {
  onSessionTriageWrite(onLocalWrite)
}

/** Test seam. */
export function configureSessionTriageSyncForTests(options: {
  write?: TriageRemoteWrite
  onFailed?: (error: unknown) => void
}) {
  remoteWrite = options.write ?? defaultRemoteWrite
  onWriteFailed = options.onFailed ?? defaultWriteFailed
  onSessionTriageWrite(onLocalWrite)
}

/** Test seam. */
export function resetSessionTriageSyncForTests() {
  rowRefs.clear()
  watermarks.clear()
  chains.clear()
  $triageSyncedKeys.set([])
  onSessionTriageWrite(null)
}
