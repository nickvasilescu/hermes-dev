import { atom } from 'nanostores'

import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import { persistentAtom } from '@/lib/persisted'
import type { SessionInfo } from '@/types/hermes'

import { notify, notifyError } from './notifications'

/**
 * A chat's own auto-settle rule (after T3's thread menu: Auto-settle behavior ▸ Follow settings /
 * Never). `'never'` keeps the chat out of automatic settling, which in this fork means settling
 * when its pull request merges or closes (renderer: store/pr-auto-settle.ts; gateway:
 * gateway/pr_watch.py). `null` follows the profile's Settings → Sessions → Pull requests rules.
 *
 * A backend whose rows carry `auto_settle` owns the value (`sessions.auto_settle`, lineage-wide);
 * this store then only holds the writes this window made until the rows report them, so the menu
 * and the renderer's watcher act on a change at once. Against an older backend (no field, and no
 * server-side PR watcher either) the rule lives in localStorage, like triage did before the
 * backend kept it, and only the renderer's watcher reads it.
 */

export type ChatAutoSettle = 'never' | null

type Row = Pick<SessionInfo, 'auto_settle' | 'connection_id' | 'id' | 'profile'>

/** Writes the rows may not show yet, by chat key (`sessionRowKey`). */
export const $autoSettleWrites = atom<Record<string, ChatAutoSettle>>({})

const LOCAL_CAP = 500

/** Chats set to Never on a backend that can't keep the rule, by chat key. */
export const $autoSettleLocal = persistentAtom<Record<string, 'never'>>(
  'hermes.desktop.chatAutoSettle',
  {},
  {
    decode: raw => {
      const parsed = JSON.parse(raw) as unknown

      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, 'never'] => entry[1] === 'never'))
        : {}
    },
    encode: value => (Object.keys(value).length ? JSON.stringify(value) : null)
  }
)

/** The row's backend knows the rule (its rows carry the field, `null` when unset). */
export function autoSettleSupported(row: Pick<SessionInfo, 'auto_settle'>): boolean {
  return row.auto_settle !== undefined
}

const keyOf = (row: Row) => sessionRowKey(row)

/** Pure: the chat's rule: this window's pending write, else the row's, else the local copy. */
export function chatAutoSettle(
  row: Row,
  writes: Record<string, ChatAutoSettle> = $autoSettleWrites.get(),
  local: Record<string, 'never'> = $autoSettleLocal.get()
): ChatAutoSettle {
  const key = keyOf(row)

  if (Object.hasOwn(writes, key)) {
    return writes[key]
  }

  return (autoSettleSupported(row) ? row.auto_settle : local[key]) === 'never' ? 'never' : null
}

/** Pure: whether automatic settling may move this chat at all. */
export function autoSettleAllowed(
  row: Row,
  writes?: Record<string, ChatAutoSettle>,
  local?: Record<string, 'never'>
): boolean {
  return chatAutoSettle(row, writes, local) !== 'never'
}

function setLocal(key: string, value: ChatAutoSettle) {
  const { [key]: _drop, ...rest } = $autoSettleLocal.get()
  const next: Record<string, 'never'> = value === 'never' ? { ...rest, [key]: 'never' } : rest
  const keys = Object.keys(next)

  $autoSettleLocal.set(
    keys.length > LOCAL_CAP ? Object.fromEntries(keys.slice(-LOCAL_CAP).map(k => [k, 'never'])) : next
  )
}

export type AutoSettleRemoteWrite = (row: Row, value: ChatAutoSettle) => Promise<unknown>

async function defaultRemoteWrite(row: Row, value: ChatAutoSettle): Promise<unknown> {
  const { setSessionAutoSettleRemote } = await import('@/api/sessions')
  const connectionId = row.connection_id?.trim()
  const profile = row.profile?.trim() || 'default'

  return setSessionAutoSettleRemote(row.id, value, connectionId ? { connectionId, profile } : profile)
}

let remoteWrite: AutoSettleRemoteWrite = defaultRemoteWrite

export function autoSettleMessage(value: ChatAutoSettle): string {
  return value === 'never' ? "This chat won't settle on its own" : 'This chat follows your auto-settle settings'
}

/** Set the chat's rule: shown at once, written to its backend, put back (with a notice) on failure.
 *  A backend without the field keeps nothing, so the rule is kept here instead. */
export async function setChatAutoSettle(row: Row, value: ChatAutoSettle): Promise<boolean> {
  const key = keyOf(row)

  if (!autoSettleSupported(row)) {
    setLocal(key, value)
    notify({ durationMs: 2_500, kind: 'success', message: autoSettleMessage(value) })

    return true
  }

  const before = $autoSettleWrites.get()
  const had = Object.hasOwn(before, key)
  const previous = before[key]

  $autoSettleWrites.set({ ...before, [key]: value })

  try {
    await remoteWrite(row, value)
  } catch (error) {
    const next = { ...$autoSettleWrites.get() }

    if (had) {
      next[key] = previous
    } else {
      delete next[key]
    }

    $autoSettleWrites.set(next)
    notifyError(error, "Couldn't save this chat's auto-settle rule; it was put back.")

    return false
  }

  notify({ durationMs: 2_500, kind: 'success', message: autoSettleMessage(value) })

  return true
}

/** Drop the writes the rows now report, so a later change made elsewhere shows through. */
export function confirmAutoSettleWrites(rows: readonly Row[]): void {
  const writes = $autoSettleWrites.get()

  if (!Object.keys(writes).length) {
    return
  }

  const confirmed = rows
    .filter(row => autoSettleSupported(row))
    .map(row => [keyOf(row), row.auto_settle ?? null] as const)
    .filter(([key, value]) => Object.hasOwn(writes, key) && writes[key] === value)

  if (confirmed.length) {
    const next = { ...writes }

    for (const [key] of confirmed) {
      delete next[key]
    }

    $autoSettleWrites.set(next)
  }
}

export function configureChatAutoSettleForTests(options: { remoteWrite?: AutoSettleRemoteWrite }): void {
  remoteWrite = options.remoteWrite ?? defaultRemoteWrite
}

export function resetChatAutoSettleForTests(): void {
  remoteWrite = defaultRemoteWrite
  $autoSettleWrites.set({})
  $autoSettleLocal.set({})
}
