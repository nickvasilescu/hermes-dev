import { persistentAtom } from '@/lib/persisted'

/**
 * The Inbox's order, after T3 Code's Active section: a chat keeps its place. New activity never
 * moves it. A chat lists by when it started, or by when it last came back from Settled or Snoozed
 * (that puts it on top), until you drag it somewhere else. Keys are numbers in the same space as
 * those times (unix seconds), higher first, so a dragged chat sits between its neighbours' keys.
 */
export interface InboxOrderRecord {
  /** A chat's place as you dragged it. Cleared when it is settled or snoozed. */
  keys: Record<string, number>
  /** When a chat last came back from a shelf (unix seconds). */
  returned: Record<string, number>
  /** Chats on a shelf right now, so their return can be stamped once seen. */
  shelved: Record<string, true>
}

const EMPTY: InboxOrderRecord = { keys: {}, returned: {}, shelved: {} }

function numberRecord(value: unknown): Record<string, number> {
  return Object.fromEntries(
    Object.entries(value && typeof value === 'object' ? value : {}).filter(([, v]) => Number.isFinite(v))
  )
}

export const $inboxOrder = persistentAtom<InboxOrderRecord>('hermes.desktop.inboxOrder', EMPTY, {
  decode: raw => {
    const parsed = JSON.parse(raw) as Partial<InboxOrderRecord> | null

    return {
      keys: numberRecord(parsed?.keys),
      returned: numberRecord(parsed?.returned),
      shelved: Object.fromEntries(Object.keys(parsed?.shelved ?? {}).map(key => [key, true as const]))
    }
  },
  encode: value => JSON.stringify(value)
})

export interface InboxOrderItem {
  key: string
  /** When the chat started (unix seconds): its place until it is moved or comes back. */
  startedAt: number
}

/** Pure: an item's sort key. Higher lists first. */
export function inboxSortKey(item: InboxOrderItem, record: InboxOrderRecord): number {
  return record.keys[item.key] ?? Math.max(item.startedAt || 0, record.returned[item.key] ?? 0)
}

/** Pure: the items in Inbox order. Ties break on the key so the order never flickers. */
export function sortInbox<T extends InboxOrderItem>(items: readonly T[], record: InboxOrderRecord): T[] {
  return [...items].sort(
    (a, b) => inboxSortKey(b, record) - inboxSortKey(a, record) || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0)
  )
}

/** Gap kept above the top chat when one is dragged there, small enough that a new chat still wins. */
const TOP_STEP = 0.001

/**
 * Pure: the key that drops `moved` at `index` of `ordered` (the list as shown, `moved` included).
 * Null when the drop would not change its place.
 */
export function keyForDrop(
  ordered: readonly InboxOrderItem[],
  moved: string,
  index: number,
  record: InboxOrderRecord
): null | number {
  const from = ordered.findIndex(item => item.key === moved)
  const rest = ordered.filter(item => item.key !== moved)
  const at = Math.max(0, Math.min(index > from && from >= 0 ? index - 1 : index, rest.length))

  if (from === at || rest.length === 0) {
    return null
  }

  const above = rest[at - 1]
  const below = rest[at]

  if (above && below) {
    return (inboxSortKey(above, record) + inboxSortKey(below, record)) / 2
  }

  return above ? inboxSortKey(above, record) - 1 : inboxSortKey(below, record) + TOP_STEP
}

export function placeInboxItem(key: string, sortKey: number) {
  const current = $inboxOrder.get()
  $inboxOrder.set({ ...current, keys: { ...current.keys, [key]: sortKey } })
}

/**
 * Pure: the record after one look at the list. A chat on a shelf loses its dragged place; one that
 * is back in the list after a shelf is stamped as returned now, which lists it on top.
 */
export function syncedInboxOrder(
  record: InboxOrderRecord,
  shelvedKeys: readonly string[],
  activeKeys: readonly string[],
  now: number
): InboxOrderRecord {
  const keys = { ...record.keys }
  const returned = { ...record.returned }
  const shelved = { ...record.shelved }
  let changed = false

  for (const key of shelvedKeys) {
    if (!shelved[key] || key in keys) {
      shelved[key] = true
      delete keys[key]
      changed = true
    }
  }

  for (const key of activeKeys) {
    if (shelved[key]) {
      delete shelved[key]
      returned[key] = now
      changed = true
    }
  }

  return changed ? { keys, returned, shelved } : record
}

export function syncInboxOrder(shelvedKeys: readonly string[], activeKeys: readonly string[]) {
  const current = $inboxOrder.get()
  const next = syncedInboxOrder(current, shelvedKeys, activeKeys, Date.now() / 1000)

  if (next !== current) {
    $inboxOrder.set(next)
  }
}
