import { persistentAtom } from '@/lib/persisted'
import { dismissNotification, notify } from '@/store/notifications'

/**
 * Settle and Snooze: inbox-zero triage for sidebar chats (after T3 Code's sidebar).
 *
 * - Settle: "done until I talk to it". The chat folds into the Settled shelf and stays there through
 *   anything it does on its own: background job results, subagent completions, /loop and heartbeat
 *   ticks. It comes back when you send it a message (`releaseTriageOnSend`), when it needs input,
 *   or when a run fails.
 * - Snooze: "not now". The chat hides until a chosen time; the same three things end it early.
 *
 * T3 Code draws the same line: background wakes, delegated completions and scheduled runs "continue
 * work the user already snoozed, so only a message someone actually sent ends the snooze."
 *
 * Scope: entries are keyed by `sessionRowKey` (connection · profile · id), so one profile's or
 * machine's triage never bleeds into another's. The backend owns it where its session rows carry
 * `settled_at` (store/session-triage-sync.ts hydrates this cache from them and writes every change
 * through); localStorage is the offline cache, and the only copy against an older backend. Such a
 * backend also stamps `last_user_message_at` on a message a person sent from any surface (TUI, a
 * messaging app), so a send elsewhere releases a chat settled here too.
 */

export interface SessionTriageEntry {
  /** ms epoch the chat was settled. */
  settledAt?: number
  /** Local IDs of requests already visible when explicitly settled. */
  filedInput?: string
  /** ms epoch the snooze ends. `INDEFINITE_SNOOZE_UNTIL` = until woken by hand. */
  snoozedUntil?: number
  snoozedAt?: number
}

export type SessionTriageRecord = Record<string, SessionTriageEntry>

export type SessionTriageState = 'settled' | 'snoozed' | null

/** 9999-12-31T23:59:59Z, T3's "until I wake it". JSON-safe, unlike Infinity. */
export const INDEFINITE_SNOOZE_UNTIL = Date.UTC(9999, 11, 31, 23, 59, 59)

export const UNDO_WINDOW_MS = 5_000

const UNDO_TOAST_ID = 'session-triage-undo'

function sanitize(value: unknown): SessionTriageRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }

  const out: SessionTriageRecord = {}

  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') {
      continue
    }

    const entry: SessionTriageEntry = {}
    const { settledAt, snoozedAt, snoozedUntil, filedInput } = raw as Record<string, unknown>

    if (typeof settledAt === 'number' && Number.isFinite(settledAt)) {
      entry.settledAt = settledAt
      if (typeof filedInput === 'string') {
        entry.filedInput = filedInput
      }
    }

    if (typeof snoozedUntil === 'number' && Number.isFinite(snoozedUntil)) {
      entry.snoozedUntil = snoozedUntil
      entry.snoozedAt = typeof snoozedAt === 'number' && Number.isFinite(snoozedAt) ? snoozedAt : undefined
    }

    if (entry.settledAt !== undefined || entry.snoozedUntil !== undefined) {
      out[key] = entry
    }
  }

  return out
}

export const $sessionTriage = persistentAtom<SessionTriageRecord>(
  'hermes.desktop.sessionTriage',
  {},
  {
    decode: raw => sanitize(JSON.parse(raw)),
    encode: value => (Object.keys(value).length ? JSON.stringify(value) : null)
  }
)

interface TriageRowFacts {
  /** The row's live dot (`SessionDotState`). */
  dot?: string
  inputId?: string
  /** ms epoch the chat's last turn failed, when it did (`$failedTurnAtBySession`). */
  failedAt?: number
  /** Seconds epoch, as `SessionInfo.last_user_message_at`: a message a person sent, from any
   *  surface. Automatic wakes never move it. Absent on an older backend. */
  lastUserMessageAt?: null | number
}

/** A send stamped this close to the filing (the backend's clock vs this window's) doesn't release. */
export const SEND_RELEASE_GRACE_MS = 5_000

/**
 * Pure: where a chat sits right now. Activity never brings a chat back on its own (a running job,
 * its result, a new automatic turn); needing input, a failure, or a message a person sent after it
 * was filed away does.
 */
export function sessionTriageState(
  entry: SessionTriageEntry | undefined,
  facts: TriageRowFacts,
  now: number
): SessionTriageState {
  if (!entry || (facts.dot === 'needs-input' && (!facts.inputId || facts.inputId !== entry.filedInput))) {
    return null
  }

  const snoozed = entry.snoozedUntil !== undefined && entry.snoozedUntil > now
  const filedAt = (snoozed ? entry.snoozedAt : entry.settledAt) ?? 0
  const sentAt = (facts.lastUserMessageAt ?? 0) * 1000

  if ((facts.failedAt !== undefined && facts.failedAt > filedAt) || sentAt > filedAt + SEND_RELEASE_GRACE_MS) {
    return null
  }

  if (snoozed) {
    return 'snoozed'
  }

  return entry.settledAt !== undefined ? 'settled' : null
}

/** Snooze presets: 1 hour, 3 hours, tomorrow 9:00, next Monday 9:00. */
export function snoozePresets(now: number): Array<{ id: string; until: number }> {
  const at9 = (date: Date) => {
    date.setHours(9, 0, 0, 0)

    return date.getTime()
  }

  const tomorrow = new Date(now)
  tomorrow.setDate(tomorrow.getDate() + 1)

  const monday = new Date(now)
  // Days until next Monday, never today: Monday → 7.
  monday.setDate(monday.getDate() + ((8 - monday.getDay()) % 7 || 7))

  return [
    { id: 'hour', until: now + 60 * 60 * 1000 },
    { id: 'threeHours', until: now + 3 * 60 * 60 * 1000 },
    { id: 'tomorrow', until: at9(tomorrow) },
    { id: 'nextWeek', until: at9(monday) }
  ]
}

type TriageWriteListener = (keys: readonly string[], previous: SessionTriageRecord) => void

let triageWriteListener: TriageWriteListener | null = null

/** The backend sync (store/session-triage-sync.ts) hears every local change to write it through. */
export function onSessionTriageWrite(listener: TriageWriteListener | null) {
  triageWriteListener = listener
}

/** Adopt entries the backend reported (undefined = none) without echoing them back as writes. */
export function adoptSessionTriage(changes: Readonly<Record<string, SessionTriageEntry | undefined>>) {
  const next = { ...$sessionTriage.get() }

  for (const [key, entry] of Object.entries(changes)) {
    if (entry && (entry.settledAt !== undefined || entry.snoozedUntil !== undefined)) {
      next[key] = entry
    } else {
      delete next[key]
    }
  }

  $sessionTriage.set(next)
}

function patch(
  keys: readonly string[],
  change: (entry: SessionTriageEntry, key: string) => SessionTriageEntry | undefined
) {
  const current = $sessionTriage.get()
  const next = { ...current }

  for (const key of keys) {
    const changed = change(current[key] ?? {}, key)

    if (changed && (changed.settledAt !== undefined || changed.snoozedUntil !== undefined)) {
      next[key] = changed
    } else {
      delete next[key]
    }
  }

  $sessionTriage.set(next)
  triageWriteListener?.(keys, Object.fromEntries(keys.map(key => [key, current[key] ?? {}])))
}

function snapshot(keys: readonly string[]): SessionTriageRecord {
  const current = $sessionTriage.get()

  return Object.fromEntries(keys.map(key => [key, current[key] ?? {}]))
}

function restore(previous: SessionTriageRecord) {
  const before = snapshot(Object.keys(previous))
  adoptSessionTriage(previous)
  triageWriteListener?.(Object.keys(previous), before)
}

/** Settling clears a snooze: one chat, one place. A run still going settles with it. */
export function settleSessions(keys: readonly string[], now = Date.now(), filedInput?: string) {
  const previous = snapshot(keys)
  patch(keys, () => ({ settledAt: now, ...(filedInput && { filedInput }) }))

  return previous
}

export function unsettleSessions(keys: readonly string[]) {
  const previous = snapshot(keys)
  patch(keys, entry => ({ ...entry, settledAt: undefined }))

  return previous
}

/** Snoozing clears a settle. */
export function snoozeSessions(keys: readonly string[], until: number, now = Date.now()) {
  const previous = snapshot(keys)
  patch(keys, () => ({ snoozedAt: now, snoozedUntil: until }))

  return previous
}

export function unsnoozeSessions(keys: readonly string[]) {
  const previous = snapshot(keys)
  patch(keys, entry => ({ settledAt: entry.settledAt }))

  return previous
}

export interface TriageOwner {
  connectionId: string
  profile: string
}

/** A runtime and stored id are only unique within the send's original owner. */
function matchesSend(key: string, sent: Set<string>, owner?: TriageOwner): boolean {
  try {
    const parsed: unknown = JSON.parse(key)
    if (!Array.isArray(parsed) || !sent.has(parsed[2])) {
      return false
    }
    return !owner || ((parsed[0] || 'local') === (owner.connectionId || 'local') && parsed[1] === owner.profile)
  } catch {
    return false
  }
}

/**
 * You sent the chat a message: it is yours again, so its settle and its snooze end. Takes every id
 * the send knows (runtime and stored); the gateway accepted the message before this runs.
 */
export function releaseTriageOnSend(ids: Iterable<null | string | undefined>, owner?: TriageOwner) {
  const sent = new Set([...ids].filter((id): id is string => Boolean(id)))
  const keys = Object.keys($sessionTriage.get()).filter(key => matchesSend(key, sent, owner))

  if (keys.length && (owner || keys.length === 1)) {
    patch(keys, () => undefined)
  }
}

export type TriageUndoKind =
  | 'settled'
  | 'snoozed'
  | 'unsettled'
  | 'unsnoozed'
  | 'agent-settled'
  | 'agent-snoozed'
  | 'agent-woken'

interface PendingUndo {
  kind: TriageUndoKind
  count: number
  steps: Array<() => void>
  timer: number
}

let pendingUndo: PendingUndo | null = null

/** Run the open undo, newest step first. Returns whether there was one. */
export function undoLastTriage(): boolean {
  const pending = pendingUndo

  if (!pending) {
    return false
  }

  pendingUndo = null
  window.clearTimeout(pending.timer)
  dismissNotification(UNDO_TOAST_ID)

  for (const step of [...pending.steps].reverse()) {
    step()
  }

  return true
}

/**
 * Offer the 5-second Undo toast. Repeats of the same action within the window share ONE toast
 * ("Settled 3 chats") and one Undo restores all of them.
 */
export function offerTriageUndo(input: {
  kind: TriageUndoKind
  previous: SessionTriageRecord
  /** Extra restore work the caller owns (e.g. re-pinning a chat settling unpinned). */
  alsoRestore?: () => void
  /** What the toast counts, when it is not the chats in `previous` (an agent action). */
  count?: number
  message: (count: number) => string
  undoLabel: string
}) {
  const step = () => {
    restore(input.previous)
    input.alsoRestore?.()
  }

  const count = input.count ?? Object.keys(input.previous).length
  const stacked = pendingUndo && pendingUndo.kind === input.kind ? pendingUndo : null

  if (pendingUndo) {
    window.clearTimeout(pendingUndo.timer)
  }

  pendingUndo = {
    kind: input.kind,
    count: (stacked?.count ?? 0) + count,
    steps: [...(stacked?.steps ?? []), step],
    timer: window.setTimeout(() => {
      pendingUndo = null
    }, UNDO_WINDOW_MS)
  }

  notify({
    action: { label: input.undoLabel, onClick: () => void undoLastTriage() },
    durationMs: UNDO_WINDOW_MS,
    id: UNDO_TOAST_ID,
    kind: 'success',
    message: input.message(pendingUndo.count)
  })
}

/** Test seam. */
export function resetSessionTriageForTests() {
  if (pendingUndo) {
    window.clearTimeout(pendingUndo.timer)
  }

  pendingUndo = null
  $sessionTriage.set({})
}
