// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import type { SessionInfo, SidebarSessionsResponse } from '@/hermes'
import { $sessions } from '@/store/session'
import { $sessionTriage, resetSessionTriageForTests, sessionTriageState, settleSessions } from '@/store/session-triage'
import { configureSessionTriageSyncForTests, resetSessionTriageSyncForTests } from '@/store/session-triage-sync'

import { useSessionListActions } from './use-session-list-actions'

const list = vi.fn()
vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getCronJobs: async () => [],
  listSidebarSessions: () => list()
}))

const chat = {
  connection_id: 'orgo',
  id: 'chat',
  last_active: 1000,
  message_count: 3,
  profile: 'default',
  settled_at: null,
  source: 'desktop',
  started_at: 900,
  title: 'Chat'
} as SessionInfo
const page = (settled_at: null | number): SidebarSessionsResponse => ({
  cron: { sessions: [] },
  messaging: { sessions: [] },
  recents: { sessions: [{ ...chat, settled_at }] }
})

afterEach(() => {
  vi.useRealTimers()
  resetSessionTriageSyncForTests()
  resetSessionTriageForTests()
  $sessions.set([])
})

it('keeps an idle chat settled through repeated list confirmations and unrelated background updates', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })

  const write = vi.fn(async () => {})
  configureSessionTriageSyncForTests({ write })
  const { result } = renderHook(() => useSessionListActions({ profileScope: 'default' }))
  const refresh = async (stamp: null | number) => {
    list.mockResolvedValueOnce(page(stamp))
    await act(async () => result.current.refreshSessions())
  }
  const key = sessionRowKey(chat)
  const states = []
  await refresh(null)
  for (let cycle = 0; cycle < 3; cycle++) {
    const now = Date.now()
    await act(async () => {
      settleSessions([key], now)
    })
    await refresh(now / 1000)
    expect($sessions.get()[0].settled_at).toBe(now / 1000)
    vi.setSystemTime(now + 60_000)
    // A local unread update republishes the cached row, not a fresh server read.
    $sessions.set($sessions.get().map(row => ({ ...row, unread: !row.unread })))
    states.push(sessionTriageState($sessionTriage.get()[key], {}, Date.now()))
  }
  expect(states).toEqual(['settled', 'settled', 'settled'])
  expect(write).toHaveBeenCalledTimes(3)
  await refresh(null)
  expect($sessionTriage.get()[key]).toBeUndefined()
})
