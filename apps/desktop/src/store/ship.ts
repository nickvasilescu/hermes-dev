import { atom, computed, type ReadableAtom } from 'nanostores'

import type { HermesShipStatus } from '@/global'
import { desktopGit } from '@/lib/desktop-git'
import type { ShipStep } from '@/lib/ship-action'

import { $sessionStates } from './session-states'
import { $shipStatusByCwd } from './ship-status-cache'
import { $workspaceChangeTick } from './workspace-events'

// State behind the chat header's ship control: one HermesShipStatus per checkout (cwd), refreshed
// on the edges that change it — a file-mutating tool, a turn settling in that folder, window focus,
// and every ship action — plus a slow poll while a PR's checks are still running, so CI turning
// green shows up without a click. Mirrors coding-status.ts's per-cwd, registered-while-mounted model.

const STALE_MS = 15_000
const CHANGE_DEBOUNCE_MS = 1_200
const PENDING_CHECKS_POLL_MS = 30_000
export const SHIP_SUCCESS_TTL_MS = 8_000

export interface ShipSuccessNotice {
  at: number
  label: string
}

/** The step label of the action running in a cwd ("Pushing…"), absent when idle. */
export const $shipBusyByCwd = atom<Record<string, string>>({})
/** Epoch ms when the current ship operation started per cwd, for inline elapsed timers. */
export const $shipBusyStartByCwd = atom<Record<string, number>>({})
/** Short-lived inline green success notice shown right in the Ship button after an action lands. */
export const $shipSuccessByCwd = atom<Record<string, ShipSuccessNotice>>({})

const statusAtoms = new Map<string, ReadableAtom<HermesShipStatus | null | undefined>>()
const busyAtoms = new Map<string, ReadableAtom<string | undefined>>()
const busyStartAtoms = new Map<string, ReadableAtom<number | undefined>>()
const successAtoms = new Map<string, ReadableAtom<ShipSuccessNotice | undefined>>()
const successTimers = new Map<string, ReturnType<typeof setTimeout>>()

const key = (cwd: null | string | undefined) => cwd?.trim() || ''

/** `undefined` until the first read lands; `null` off-repo. */
export function shipStatusFor(cwd: null | string | undefined): ReadableAtom<HermesShipStatus | null | undefined> {
  const k = key(cwd)
  let store = statusAtoms.get(k)

  if (!store) {
    store = computed($shipStatusByCwd, byCwd => (k ? byCwd[k] : null))
    statusAtoms.set(k, store)
  }

  return store
}

export function shipBusyFor(cwd: null | string | undefined): ReadableAtom<string | undefined> {
  const k = key(cwd)
  let store = busyAtoms.get(k)

  if (!store) {
    store = computed($shipBusyByCwd, byCwd => (k ? byCwd[k] : undefined))
    busyAtoms.set(k, store)
  }

  return store
}

export function shipBusyStartFor(cwd: null | string | undefined): ReadableAtom<number | undefined> {
  const k = key(cwd)
  let store = busyStartAtoms.get(k)

  if (!store) {
    store = computed($shipBusyStartByCwd, byCwd => (k ? byCwd[k] : undefined))
    busyStartAtoms.set(k, store)
  }

  return store
}

export function shipSuccessFor(cwd: null | string | undefined): ReadableAtom<ShipSuccessNotice | undefined> {
  const k = key(cwd)
  let store = successAtoms.get(k)

  if (!store) {
    store = computed($shipSuccessByCwd, byCwd => (k ? byCwd[k] : undefined))
    successAtoms.set(k, store)
  }

  return store
}

export function clearShipSuccess(cwd: string): void {
  const k = key(cwd)
  const timer = successTimers.get(k)

  if (timer) {
    clearTimeout(timer)
    successTimers.delete(k)
  }

  if (k in $shipSuccessByCwd.get()) {
    const next = { ...$shipSuccessByCwd.get() }
    delete next[k]
    $shipSuccessByCwd.set(next)
  }
}

export function setShipSuccess(cwd: string, label: string, ttlMs = SHIP_SUCCESS_TTL_MS): void {
  const k = key(cwd)

  if (!k || !label.trim()) {
    return
  }

  const prevTimer = successTimers.get(k)

  if (prevTimer) {
    clearTimeout(prevTimer)
  }

  const notice: ShipSuccessNotice = { at: Date.now(), label: label.trim() }
  $shipSuccessByCwd.set({ ...$shipSuccessByCwd.get(), [k]: notice })

  const timer = setTimeout(() => {
    successTimers.delete(k)
    clearShipSuccess(k)
  }, ttlMs)

  successTimers.set(k, timer)
}

export function setShipBusy(cwd: string, step: null | string): void {
  const k = key(cwd)
  const next = { ...$shipBusyByCwd.get() }
  const nextStarts = { ...$shipBusyStartByCwd.get() }

  if (step) {
    clearShipSuccess(k)
    next[k] = step

    if (!(k in nextStarts)) {
      nextStarts[k] = Date.now()
    }
  } else {
    delete next[k]
    delete nextStarts[k]
  }

  $shipBusyByCwd.set(next)
  $shipBusyStartByCwd.set(nextStarts)
}

const fetchedAt = new Map<string, number>()
const seqByCwd = new Map<string, number>()

/** Read the checkout's ship status. Skips a fresh read unless forced; a stale answer never lands. */
export async function refreshShipStatus(cwd: null | string | undefined, force = false): Promise<void> {
  const k = key(cwd)
  const ship = desktopGit()?.ship

  if (!k || !ship) {
    return
  }

  if (!force && Date.now() - (fetchedAt.get(k) ?? 0) < STALE_MS) {
    return
  }

  const seq = (seqByCwd.get(k) ?? 0) + 1
  seqByCwd.set(k, seq)
  fetchedAt.set(k, Date.now())

  const status = await ship.status(k).catch(() => null)

  if (seqByCwd.get(k) === seq) {
    $shipStatusByCwd.set({ ...$shipStatusByCwd.get(), [k]: status })
  }
}

const registered = new Map<string, number>()

/** Keep a cwd in the refresh set while a control shows it. Returns the unregister. */
export function registerShipCwd(cwd: null | string | undefined): (() => void) | undefined {
  const k = key(cwd)

  if (!k) {
    return undefined
  }

  registered.set(k, (registered.get(k) ?? 0) + 1)
  void refreshShipStatus(k)

  return () => {
    const left = (registered.get(k) ?? 1) - 1

    if (left > 0) {
      registered.set(k, left)
    } else {
      registered.delete(k)
    }
  }
}

function refreshRegistered(force: boolean): void {
  for (const k of registered.keys()) {
    void refreshShipStatus(k, force)
  }
}

// ── Dialogs ──────────────────────────────────────────────────────────────────

export type ShipDialogKind = 'branch' | 'commit' | 'guard' | 'merge' | 'pr' | 'prCard' | 'publish'

export interface ShipDialogRequest {
  kind: ShipDialogKind
  cwd: string
  /** The control instance that opened it renders it (one header can show several controls). */
  owner: string
  sessionId: null | string
  /** For `guard`: the steps to run once the user picks branch-or-push. */
  steps?: ShipStep[]
  /** Opened by the app, not a click (a finished turn): it must not take focus from the composer. */
  quiet?: boolean
}

export const $shipDialog = atom<null | ShipDialogRequest>(null)

export function openShipDialog(request: ShipDialogRequest): void {
  $shipDialog.set(request)
}

export function closeShipDialog(): void {
  $shipDialog.set(null)
}

/** A request for the PR card of a checkout, claimed by whichever ship control shows that folder. */
export const $shipPrCardNudge = atom<null | { at: number; cwd: string }>(null)

/** An unclaimed nudge (no header shows the folder) is dropped rather than firing later. */
export const PR_CARD_NUDGE_TTL_MS = 10_000

export function nudgeShipPrCard(cwd: string): void {
  $shipPrCardNudge.set({ at: Date.now(), cwd: key(cwd) })
}

// ── Triggers ─────────────────────────────────────────────────────────────────

let changeTimer: ReturnType<typeof setTimeout> | null = null

$workspaceChangeTick.subscribe(() => {
  if (changeTimer) {
    clearTimeout(changeTimer)
  }

  changeTimer = setTimeout(() => {
    changeTimer = null
    refreshRegistered(true)
  }, CHANGE_DEBOUNCE_MS)
})

// A turn settling in a registered folder: the agent may have committed, pushed or opened a PR.
let busyByRuntime: Record<string, boolean> = {}

$sessionStates.subscribe(states => {
  const next: Record<string, boolean> = {}

  for (const [runtimeId, state] of Object.entries(states)) {
    next[runtimeId] = state.busy
    const cwd = key(state.cwd)

    if (busyByRuntime[runtimeId] && !state.busy && registered.has(cwd)) {
      void refreshShipStatus(cwd, true)
    }
  }

  busyByRuntime = next
})

function pollPendingChecks(): void {
  if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
    return
  }

  const byCwd = $shipStatusByCwd.get()

  for (const k of registered.keys()) {
    if (byCwd[k]?.pr?.state === 'open' && byCwd[k]?.pr?.checks.state === 'pending') {
      void refreshShipStatus(k, true)
    }
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('focus', () => refreshRegistered(false))
  window.setInterval(pollPendingChecks, PENDING_CHECKS_POLL_MS)
}

export function _resetShipForTests(): void {
  for (const timer of successTimers.values()) {
    clearTimeout(timer)
  }

  successTimers.clear()
  $shipStatusByCwd.set({})
  $shipBusyByCwd.set({})
  $shipBusyStartByCwd.set({})
  $shipSuccessByCwd.set({})
  $shipDialog.set(null)
  $shipPrCardNudge.set(null)
  fetchedAt.clear()
  seqByCwd.clear()
  registered.clear()
}
