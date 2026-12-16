import { describe, expect, it } from 'vitest'

import { type InboxOrderRecord, keyForDrop, sortInbox, syncedInboxOrder } from './inbox-order'

const empty = (): InboxOrderRecord => ({ keys: {}, returned: {}, shelved: {} })
const item = (key: string, startedAt: number) => ({ key, startedAt })
const keys = (items: { key: string }[]) => items.map(entry => entry.key)

describe('Inbox order (after T3 Active)', () => {
  const list = [item('old', 100), item('new', 300), item('mid', 200)]

  it('lists by when a chat started, newest first, and never by its last activity', () => {
    expect(keys(sortInbox(list, empty()))).toEqual(['new', 'mid', 'old'])
  })

  it('keeps a dragged chat where it was dropped', () => {
    const record = empty()
    const shown = sortInbox(list, record)
    // Drop "old" between "new" and "mid".
    record.keys.old = keyForDrop(shown, 'old', 1, record)!

    expect(keys(sortInbox(list, record))).toEqual(['new', 'old', 'mid'])

    // To the top, then the bottom.
    record.keys.mid = keyForDrop(sortInbox(list, record), 'mid', 0, record)!
    expect(keys(sortInbox(list, record))).toEqual(['mid', 'new', 'old'])
    record.keys.mid = keyForDrop(sortInbox(list, record), 'mid', 3, record)!
    expect(keys(sortInbox(list, record))).toEqual(['new', 'old', 'mid'])
  })

  it('lists a chat started after a drag above it', () => {
    const record = empty()
    record.keys.old = keyForDrop(sortInbox(list, record), 'old', 0, record)!

    expect(keys(sortInbox([...list, item('newest', 400)], record))[0]).toBe('newest')
  })

  it('ignores a drop that leaves the chat where it is', () => {
    const shown = sortInbox(list, empty())

    expect(keyForDrop(shown, 'mid', 1, empty())).toBeNull()
    expect(keyForDrop(shown, 'mid', 2, empty())).toBeNull()
  })

  it('puts a chat back from a shelf on top and forgets where it had been dragged', () => {
    let record = empty()
    record.keys.old = 999
    record = syncedInboxOrder(record, ['old'], ['new', 'mid'], 500)

    expect(record.keys.old).toBeUndefined()
    expect(record.shelved.old).toBe(true)

    record = syncedInboxOrder(record, [], ['new', 'mid', 'old'], 600)

    expect(record.shelved.old).toBeUndefined()
    expect(keys(sortInbox(list, record))).toEqual(['old', 'new', 'mid'])
  })

  it('answers the same record when nothing changed, so it never rewrites storage', () => {
    const record = empty()

    expect(syncedInboxOrder(record, [], ['new'], 1)).toBe(record)
  })
})
