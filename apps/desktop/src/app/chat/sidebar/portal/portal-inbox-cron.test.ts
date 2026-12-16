import { describe, expect, it, vi } from 'vitest'

import type { InboxItem } from '@/store/inbox'

import type { SessionTriageControls } from '../session-row-triage'
import { sessionRowKey } from '../simplified-session-identity'

import { cronInboxItems, cronResultRow, withCronSettle } from './portal-inbox-cron'

const item = (id: string, over: Partial<InboxItem> = {}): InboxItem => ({
  delivered_at: 1_700_000_000,
  job_id: `job-${id}`,
  job_name: `Job ${id}`,
  preview: '',
  running: false,
  session_id: id,
  unread: true,
  ...over
})

describe('cronInboxItems', () => {
  it('cards unread finished runs only: a running or read run has nothing for you', () => {
    const items = [item('a'), item('b', { running: true }), item('c', { unread: false })]

    expect(cronInboxItems(items, null, null).map(run => run.session_id)).toEqual(['a'])
  })

  it('keeps the run opened from its card while it is on screen, though opening read it', () => {
    const read = [item('a', { unread: false })]

    expect(cronInboxItems(read, 'a', 'a')).toHaveLength(1)
    expect(cronInboxItems(read, 'other', 'a')).toHaveLength(0)
    expect(cronInboxItems(read, 'a', null)).toHaveLength(0)
  })
})

describe('withCronSettle', () => {
  const controls = (): SessionTriageControls => ({
    settle: vi.fn(),
    snooze: vi.fn(),
    snoozedUntilOf: () => undefined,
    stateOf: () => null,
    unsettle: vi.fn(),
    unsnooze: vi.fn()
  })

  it('leaves chats to the triage store and never shelves a result', () => {
    const triage = controls()
    const row = cronResultRow(item('a', { unread: false }), 'default', null)
    const entry = { cron: item('a', { unread: false }), key: sessionRowKey(row), row, startedAt: 0 }
    const wrapped = withCronSettle(triage, [entry])
    const chat = { ...row, id: 'chat', source: 'local' }

    wrapped?.settle(chat)
    expect(triage.settle).toHaveBeenCalledWith(chat)

    wrapped?.settle(row)
    expect(triage.settle).toHaveBeenCalledTimes(1)
  })
})
