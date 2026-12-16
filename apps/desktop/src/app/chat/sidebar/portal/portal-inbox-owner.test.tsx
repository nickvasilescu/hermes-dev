// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { setApiRequestConnection } from '@/api/client'
import { resolveStoredSession, upsertOptimisticSession } from '@/app/session/hooks/use-session-actions/utils'
import { useSessionListActions } from '@/app/session/hooks/use-session-list-actions'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { createClientSessionState } from '@/lib/chat-runtime'
import { _resetCoveredSessionRowsForTests } from '@/store/covered-session-rows'
import { jumpToInboxCard } from '@/store/inbox-jump'
import {
  $activeSessionId,
  $selectedStoredSessionId,
  $sessions,
  _resetSessionOwnerHintsForTests,
  setSessionOwnerHint
} from '@/store/session'
import { clearAllSessionStates, publishSessionState, recordSessionEventScope } from '@/store/session-states'
import { resetSessionTriageForTests } from '@/store/session-triage'
import { configureSessionTriageSyncForTests, resetSessionTriageSyncForTests } from '@/store/session-triage-sync'
import { makeSessionInfo } from '@/test/session-info'

import { sessionRowKey } from '../simplified-session-identity'
import { useAgentSidebar } from '../use-agent-sidebar'

import { PortalInboxList } from './portal-inbox'

const orgo = makeSessionInfo({
  connection_id: 'orgo',
  id: 'local-chat',
  message_count: 3,
  profile: 'default',
  settled_at: null,
  source: 'desktop',
  title: 'Same title'
})
const local = { ...orgo, connection_id: 'local' }
const open = vi.fn()

function Inbox() {
  const { shared, rows, pinned, triaged } = useAgentSidebar({
    onResumeSession: open
  } as unknown as Parameters<typeof useAgentSidebar>[0])
  return (
    <RootTooltipProvider>
      <PortalInboxList listProps={shared} pinned={pinned} rows={rows} searching={false} {...triaged} />
    </RootTooltipProvider>
  )
}

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  open.mockReset()
  $selectedStoredSessionId.set(null)
  $activeSessionId.set(null)
  clearAllSessionStates()
  _resetSessionOwnerHintsForTests({ storage: true })
  _resetCoveredSessionRowsForTests()
  resetSessionTriageSyncForTests()
  resetSessionTriageForTests()
  setApiRequestConnection(null)
  $sessions.set([])
})

function setup() {
  const route = { connectionId: 'orgo', profile: 'default' }
  setSessionOwnerHint(orgo.id, route)
  $selectedStoredSessionId.set(orgo.id)
  $activeSessionId.set('runtime')
  recordSessionEventScope({ ...route, session_id: 'runtime' })
  const response = vi.fn()
  vi.stubGlobal('hermesDesktop', { api: response })
  const { result } = renderHook(() => useSessionListActions({ profileScope: 'all' }))
  return async (rows: (typeof orgo)[], uncovered: string[] = []) => {
    response.mockResolvedValue({
      cron: { sessions: [] },
      messaging: { sessions: [] },
      recents: { sessions: rows, uncovered_connections: uncovered }
    })
    await act(async () => result.current.refreshSessions())
  }
}

it('does not keep a stale local row alive on the remote selection across reconnect and settle', async () => {
  const refresh = setup()
  const write = vi.fn(async () => {})
  configureSessionTriageSyncForTests({ write })
  // A stale optimistic route and hint must not outrank the socket that actually resumed the chat.
  upsertOptimisticSession({} as Parameters<typeof upsertOptimisticSession>[0], orgo.id, orgo.title, null, null, 1, {
    connectionId: 'local',
    profile: 'default'
  })
  setApiRequestConnection('orgo')
  await refresh([orgo])
  const { container } = render(<Inbox />)
  const cards = () => [...container.querySelectorAll<HTMLElement>('.portal-inbox-card[data-session-key]')]
  expect(cards().map(card => card.dataset.sessionKey)).toEqual([sessionRowKey(orgo)])
  expect(cards()[0].getAttribute('aria-current')).toBe('page')
  act(() => setApiRequestConnection(null))
  await refresh([], ['orgo'])
  expect(cards().map(card => card.dataset.sessionKey)).toEqual([sessionRowKey(orgo)])
  act(() => setApiRequestConnection('orgo'))
  await refresh([orgo])
  expect(cards().map(card => card.dataset.sessionKey)).toEqual([sessionRowKey(orgo)])
  act(() => {
    jumpToInboxCard(1)
    jumpToInboxCard(2)
  })
  expect(open).toHaveBeenCalledTimes(1)
  expect(open).toHaveBeenCalledWith(orgo.id, expect.objectContaining({ connection_id: 'orgo' }))
  await act(async () => {
    fireEvent.click(cards()[0].querySelector('.portal-row-settle')!)
  })
  expect(write).toHaveBeenCalledWith(expect.objectContaining({ id: orgo.id, connectionId: 'orgo' }), expect.anything())
  act(() => setApiRequestConnection(null))
  await refresh([], ['orgo'])
  act(() => setApiRequestConnection('orgo'))
  await refresh([{ ...orgo, settled_at: Date.now() / 1000 }])
  expect(cards()).toHaveLength(0)
  expect($sessions.get().map(row => row.connection_id)).toEqual(['orgo'])
})

it.each([true, false])('a background turn cannot keep another owner alive (busy: %s)', async busy => {
  const refresh = setup()
  $selectedStoredSessionId.set(null)
  $activeSessionId.set(null)
  $sessions.set([local, orgo])
  const state = createClientSessionState(orgo.id, [])
  publishSessionState('runtime', { ...state, busy: true })
  if (!busy) {
    publishSessionState('runtime', { ...state, busy: false })
  }
  await refresh([orgo])
  expect($sessions.get().map(row => row.connection_id)).toEqual(['orgo'])
})

it('resolving the remote resume by id does not evict an independent local conversation', async () => {
  $sessions.set([local])
  const api = vi.fn(async () => ({ ...orgo }))
  vi.stubGlobal('hermesDesktop', { api })
  const owner = { connectionId: 'orgo', profile: 'default' }
  const resolved = await resolveStoredSession(orgo.id, owner)
  expect(resolved?.connection_id).toBe('orgo')
  expect($sessions.get().map(row => row.connection_id)).toEqual(['orgo', 'local'])
})

it('preserves real twins and same-title chats but marks only the selected runtime owner', async () => {
  const refresh = setup()
  const other = { ...orgo, id: 'another' }
  await refresh([local, orgo, other])
  const { container } = render(<Inbox />)
  expect(container.querySelectorAll('.portal-inbox-card[data-session-key]')).toHaveLength(3)
  const current = container.querySelectorAll<HTMLElement>('.portal-inbox-card[aria-current="page"]')
  expect([...current].map(card => card.dataset.sessionKey)).toEqual([sessionRowKey(orgo)])
})
