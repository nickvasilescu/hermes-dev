import { useStore } from '@nanostores/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { MemoryRouter, useLocation } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ComposerTopSlot } from '@/app/chat/composer/composer-top-slot'
import { ComposerScopeProvider, MAIN_COMPOSER_SCOPE } from '@/app/chat/composer/scope'
import { PortalInboxList } from '@/app/chat/sidebar/portal/portal-inbox'
import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import { routeSessionId } from '@/app/routes'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { emitGatewayEvent } from '@/contrib/events'
import { createClientSessionState } from '@/lib/chat-runtime'
import { queryClient } from '@/lib/query-client'
import { $lastRoster } from '@/plugins/hermes-bots/data'
import type * as Gateway from '@/store/gateway'
import { $connection, $gatewayState, $selectedStoredSessionId, $sessionResumeRequest, $sessions } from '@/store/session'
import { $sessionDotStateById } from '@/store/session-dot-state'
import { $botChatSessionIds, $sessionStates, $sessionTiles } from '@/store/session-states'
import { $sessionTriage } from '@/store/session-triage'
import type { SessionInfo } from '@/types/hermes'

import { WorkThreadSync } from './sync'

const request = vi.hoisted(() => vi.fn())
vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<typeof Gateway>()),
  requestGatewayForAgent: request
}))

const parent = { canonical_session: { id: 'root', resolved_id: 'tip' }, name: 'default' }
const worker = {
  profile: 'default',
  session_id: 'worker',
  state: 'running',
  title: 'Check the build',
  updated_at: 1,
  workspace: 'worktree'
}
const row = {
  id: 'worker',
  source: 'desktop',
  started_at: 10,
  last_active: 11,
  connection_id: 'local',
  profile: 'default',
  title: worker.title
} as SessionInfo
const refresh = vi.fn(async () => {
  $sessions.set([row])
})

beforeEach(() => {
  vi.stubGlobal('hermesDesktop', {})
  $connection.set({ mode: 'local', connectionId: 'local' } as NonNullable<ReturnType<typeof $connection.get>>)
  $gatewayState.set('open')
  $lastRoster.set([{ name: 'default', connectionId: 'remote', canonical_session: { id: 'other-bot' } }, parent])
  $selectedStoredSessionId.set('unrelated')
  request.mockResolvedValue({ threads: [worker] })
})

afterEach(() => {
  cleanup()
  queryClient.clear()
  $connection.set(null)
  $gatewayState.set('idle')
  $lastRoster.set([])
  $selectedStoredSessionId.set(null)
  $sessions.set([])
  $sessionTriage.set({})
  $sessionResumeRequest.set(null)
  $sessionStates.set({})
  $botChatSessionIds.set(new Set())
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

it('discovers the local canonical chat off-screen, refreshing the actual Inbox without switching chats', async () => {
  const resume = $sessionResumeRequest.get()
  render(<WorkThreadSync refreshSessions={refresh} />)
  await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1))
  expect(request.mock.calls[0]?.slice(0, 4)).toEqual([
    'local',
    'default',
    'session.work_threads',
    { profile: 'default', session_id: 'root' }
  ])
  expect($sessions.get()).toEqual([row])
  expect($selectedStoredSessionId.get()).toBe('unrelated')
  expect($sessionResumeRequest.get()).toBe(resume)
  expect($sessionDotStateById.get().worker).toBe('working')
})

it('distinguishes an unknown admission from a request for input', async () => {
  $sessions.set([row])
  request.mockResolvedValue({ threads: [{ ...worker, state: 'unknown' }] })
  render(<WorkThreadSync refreshSessions={refresh} />)
  await waitFor(() => expect($sessionDotStateById.get().worker).toBe('interrupted'))
})

it('keeps one row across polls, shows blocked and queued work, and never wakes a parked or remote twin', async () => {
  const threads = ['worker', 'waiting', 'queued', 'settled', 'snoozed', 'twin'].map((id, index) => ({
    ...worker,
    session_id: id,
    summary: 'Review the output',
    state: ['starting', 'blocked', 'queued', 'blocked', 'blocked', 'running'][index]
  }))
  const rows = threads.map(thread => ({ ...row, id: thread.session_id }))
  $sessions.set([...rows, { ...row, id: 'twin', connection_id: 'other' }])
  $sessionTriage.set({
    [sessionRowKey(row, 'settled')]: { settledAt: 10 },
    [sessionRowKey(row, 'snoozed')]: { snoozedUntil: Date.now() + 60_000 }
  })
  request.mockResolvedValue({ threads })
  render(<WorkThreadSync refreshSessions={refresh} />)
  await waitFor(() => expect($sessionDotStateById.get().waiting).toBe('needs-input'))
  expect($sessionDotStateById.get()).toEqual({ worker: 'working', waiting: 'needs-input', queued: 'working' })
  request.mockResolvedValue({ threads: threads.map(t => ({ ...t, updated_at: 20 })) })
  await act(async () => {
    await queryClient.refetchQueries()
  })
  expect(refresh).not.toHaveBeenCalled()
  expect($sessions.get()).toHaveLength(7)
  request.mockResolvedValue({ threads: [] })
  await act(async () => {
    await queryClient.refetchQueries()
  })
  await waitFor(() => expect($sessionDotStateById.get()).toEqual({}))
})

function Location() {
  return <output>{routeSessionId(useLocation().pathname)}</output>
}

function Chat({ id, connectionId = 'local' }: { id: string; connectionId?: string }) {
  return (
    <MemoryRouter>
      <Location />
      <WorkThreadSync refreshSessions={refresh} />
      <ComposerScopeProvider value={{ ...MAIN_COMPOSER_SCOPE, profile: 'default', connectionId }}>
        <ComposerTopSlot sessionId={id} />
      </ComposerScopeProvider>
    </MemoryRouter>
  )
}

it('links only from the owner’s canonical chat to the actual workspace session, not another Bot tab', async () => {
  $botChatSessionIds.set(new Set(['root', 'tip', 'other-bot']))
  $sessions.set([{ ...row, id: 'worker-tip', _lineage_root_id: 'worker', profile: 'builder' }])
  request.mockResolvedValue({
    threads: [{ ...worker, profile: 'builder', state: 'blocked', summary: 'Review the output' }]
  })
  const view = render(<Chat id="tip" />)
  await screen.findByRole('button', { name: /Check the build.*Needs you/ })
  view.rerender(<Chat id="other-bot" />)
  expect(screen.queryByRole('button')).toBeNull()
  view.rerender(<Chat connectionId="remote" id="tip" />)
  expect(screen.queryByRole('button')).toBeNull()
  view.rerender(<Chat id="unrelated" />)
  expect(screen.queryByRole('button')).toBeNull()
  view.rerender(<Chat id="root" />)
  fireEvent.click(screen.getByRole('button'))
  expect($sessionResumeRequest.get()).toMatchObject({
    ownerRoute: { connectionId: 'local', profile: 'builder' },
    sessionId: 'worker-tip'
  })
  expect(screen.getByRole('status').textContent).toBe('worker-tip')
  expect($sessionTiles.get()).toHaveLength(0)
  expect($botChatSessionIds.get().has('worker-tip')).toBe(false)
  expect(refresh).not.toHaveBeenCalled()
})

it('reveals the full work title and progress together on keyboard focus', async () => {
  $botChatSessionIds.set(new Set(['tip']))
  $sessions.set([row])
  const summary = 'Verified the isolated branch includes both fixes and started checking the layout.'
  request.mockResolvedValue({ threads: [{ ...worker, summary }] })
  render(<Chat id="tip" />)
  const link = await screen.findByRole('button', { name: /Check the build.*Working/ })
  // jsdom has no native Tab focus-ring heuristics. Keep the real focus event and Tip.
  const matches = link.matches.bind(link)
  vi.spyOn(link, 'matches').mockImplementation(selector => selector === ':focus-visible' || matches(selector))
  fireEvent.keyDown(link, { key: 'Tab' })
  act(() => link.focus())
  const tip = await screen.findByRole('tooltip')
  expect(tip.textContent).toContain(worker.title)
  expect(tip.textContent).toContain(summary)
})

async function tick(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

it('shows the actual blocker in the worker composer and lets newer work outrank stopped', async () => {
  $botChatSessionIds.set(new Set(['root']))
  $sessions.set([row])
  request.mockResolvedValue({ threads: [{ ...worker, state: 'blocked', summary: 'Review the output' }] })
  const view = render(<Chat id="worker" />)
  expect(await screen.findByText('Review the output')).toBeTruthy()
  request.mockResolvedValue({
    threads: [{ ...worker, state: 'stopped', requested: true, summary: 'Review the output' }]
  })
  await act(async () => {
    $sessionStates.set({ worker: { ...createClientSessionState('worker'), busy: true } })
    await queryClient.refetchQueries()
  })
  view.rerender(<Chat id="root" />)
  expect(await screen.findByRole('button', { name: /Check the build.*Working/ })).toBeTruthy()
  expect(screen.queryByText('Review the output')).toBeNull()
})

it('polls an active thread through completion and retires its link even if the gateway keeps returning it', async () => {
  vi.useFakeTimers()
  $botChatSessionIds.set(new Set(['tip']))
  $sessions.set([row])
  render(<Chat id="tip" />)
  await tick(100)
  expect(screen.getByRole('button').textContent).toContain('Working')
  request.mockResolvedValue({ threads: [{ ...worker, state: 'completed', updated_at: Date.now() / 1000 }] })
  await tick(5_000)
  expect(screen.getByRole('button').textContent).toContain('Done')
  expect($sessionDotStateById.get().worker).toBeUndefined()
  await tick(4 * 60_000)
  expect(screen.queryByRole('button')).toBeNull()
  expect(refresh).not.toHaveBeenCalled()
})

it('ignores non-local or unavailable rosters and only probes an unsupported method once per connection', async () => {
  vi.useFakeTimers()
  request.mockRejectedValue({ code: -32601 })
  const local = $connection.get()!
  $connection.set({ ...local, mode: 'remote' })
  render(<WorkThreadSync refreshSessions={refresh} />)
  await tick(30_000)
  expect(request).not.toHaveBeenCalled()
  act(() => {
    $lastRoster.set([
      { ...parent, ghost: true },
      { ...parent, name: 'other' }
    ])
    $connection.set(local)
  })
  await tick(30_000)
  expect(request).not.toHaveBeenCalled()
  act(() => $lastRoster.set([parent]))
  await tick(100_000)
  expect(request).toHaveBeenCalledTimes(1)
  expect(refresh).not.toHaveBeenCalled()
  act(() => $gatewayState.set('closed'))
  request.mockResolvedValue({ threads: [worker] })
  act(() => $gatewayState.set('open'))
  await tick(100)
  expect(refresh).toHaveBeenCalledTimes(1)
  act(() => $connection.set({ ...local, mode: 'remote' }))
  expect($sessionDotStateById.get().worker).toBeUndefined()
})

function Inbox({ resume }: { resume: (id: string, row?: SessionInfo) => void }) {
  const rows = useStore($sessions)
  const listProps = { activeSessionId: null, onResumeSession: resume, pinnedIds: new Set<string>() }
  return (
    <RootTooltipProvider>
      <PortalInboxList
        listProps={listProps as unknown as ComponentProps<typeof PortalInboxList>['listProps']}
        pinned={[]}
        rows={rows}
        searching={false}
        settled={[]}
        snoozed={[]}
      />
    </RootTooltipProvider>
  )
}

it('recovers if the first refresh races publication, without polling the full list for an unlisted worker', async () => {
  vi.useFakeTimers()
  request.mockResolvedValue({ threads: [worker, worker, { ...worker, session_id: 'unlisted' }] })
  refresh.mockResolvedValueOnce(undefined)
  const resume = vi.fn()
  const { container } = render(
    <>
      <WorkThreadSync refreshSessions={refresh} />
      <Inbox resume={resume} />
    </>
  )
  await tick(100)
  expect(refresh).toHaveBeenCalledTimes(1)
  await tick(15_000)
  expect(refresh).toHaveBeenCalledTimes(2)
  const cards = [...container.querySelectorAll('.portal-inbox-card')].filter(card =>
    card.textContent?.includes(worker.title)
  )
  expect(cards).toHaveLength(1)
  expect(cards[0].textContent).toContain('Working')
  expect(resume).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: worker.title }))
  expect(resume).toHaveBeenCalledWith(row.id, row)
  await tick(60_000)
  expect(refresh).toHaveBeenCalledTimes(2)
})

it('picks up a handoff when the parent finishes faster than the active poll', async () => {
  vi.useFakeTimers()
  const parentRuntime = createClientSessionState('tip')
  $sessionStates.set({ messenger: { ...parentRuntime, busy: true } })
  $botChatSessionIds.set(new Set(['tip']))
  request.mockResolvedValueOnce({ threads: [] })
  render(<Chat id="messenger" />)
  await tick(100)
  expect(refresh).not.toHaveBeenCalled()
  act(() => $sessionStates.set({ messenger: parentRuntime }))
  await tick(4_000)
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button').textContent).toContain('Working')
  act(() =>
    $sessionStates.set({
      messenger: parentRuntime,
      workerRuntime: { ...createClientSessionState('worker'), needsInput: true }
    })
  )
  expect(screen.getByRole('button').textContent).toContain('Needs you')
})

it('does not publish a blocked dot to a parked twin of a compressed worker', async () => {
  const twin = { ...row, connection_id: 'elsewhere', id: 'tip-of-worker' }
  $sessions.set([{ ...row, id: 'tip-of-worker', _lineage_root_id: 'worker' }, twin])
  $sessionTriage.set({ [sessionRowKey(twin)]: { settledAt: 10 } })
  $botChatSessionIds.set(new Set(['tip']))
  request.mockResolvedValue({ threads: [{ ...worker, state: 'blocked', summary: 'Review the output' }] })
  render(<Chat id="tip" />)
  await screen.findByRole('button', { name: /Check the build.*Needs you/ })
  expect($sessionDotStateById.get()['tip-of-worker']).toBeUndefined()
  expect(refresh).not.toHaveBeenCalled()
})

it('routes a managed SSH main chat and a compressed worker without adopting a local twin', async () => {
  $connection.set({ ...$connection.get()!, mode: 'remote', remoteKind: 'ssh', connectionId: 'orgo' })
  $lastRoster.set([parent, { ...parent, connectionId: 'orgo', canonical_session: { id: 'orgo-main' } }])
  $botChatSessionIds.set(new Set(['orgo-main']))
  const remote = { ...row, connection_id: 'orgo', id: 'tip-remote', _lineage_root_id: 'worker' }
  $sessions.set([row, remote])
  request.mockResolvedValue({ threads: [{ ...worker, summary: 'Checked the fixture' }] })
  const view = render(<Chat connectionId="orgo" id="orgo-main" />)
  await screen.findByText('Checked the fixture')
  expect(request.mock.calls[0]?.slice(0, 4)).toEqual([
    'orgo',
    'default',
    'session.work_threads',
    { profile: 'default', session_id: 'orgo-main' }
  ])
  expect($selectedStoredSessionId.get()).toBe('unrelated')
  expect($sessions.get()).toEqual([row, remote])
  expect($sessionDotStateById.get().worker).toBeUndefined()
  view.rerender(<Chat connectionId="local" id="orgo-main" />)
  expect(screen.queryByRole('button')).toBeNull()
  view.rerender(<Chat connectionId="orgo" id="orgo-main" />)
  fireEvent.click(screen.getByRole('button', { name: /Check the build/ }))
  expect($sessionResumeRequest.get()).toMatchObject({ sessionId: 'tip-remote', ownerRoute: { connectionId: 'orgo' } })
})

it('only files verified reported results and remembers a manual restore on reconnect', async () => {
  const ids = ['ready', 'review', 'failed', 'pinned', 'never', 'waiting', 'manual', 'newer', 'no-proof']
  const now = Date.now() / 1000
  const rows = ids.map(id => ({
    ...row,
    id,
    pinned: id === 'pinned',
    auto_settle: id === 'never' ? ('never' as const) : null,
    last_user_message_at: id === 'newer' ? now + 10 : null
  }))
  $sessions.set(rows)
  const ready = sessionRowKey(row, 'ready')
  const manual = sessionRowKey(row, 'manual')
  $sessionTriage.set({ [manual]: { snoozedUntil: Date.now() + 60_000 } })
  request.mockResolvedValue({
    threads: ids.map(id => ({
      ...worker,
      session_id: id,
      receipt: 'receipt-' + id,
      updated_at: now,
      state: ['failed', 'review'].includes(id) ? id : 'completed',
      reported: id !== 'waiting',
      verified: id !== 'no-proof'
    }))
  })
  render(<WorkThreadSync refreshSessions={refresh} />)
  await waitFor(() => expect($sessionTriage.get()[ready]?.settledAt).toBeTruthy())
  expect(Object.keys($sessionTriage.get()).sort()).toEqual([ready, manual].sort())
  act(() => $sessionTriage.set({}))
  act(() => $gatewayState.set('closed'))
  act(() => $gatewayState.set('open'))
  await waitFor(() => expect(request).toHaveBeenCalledTimes(2))
  await act(async () => {
    await queryClient.refetchQueries()
  })
  expect($sessionTriage.get()).toEqual({})
})

it('refreshes the actual list immediately when a work tool finishes, without waiting for the turn', async () => {
  vi.useFakeTimers()
  request.mockResolvedValueOnce({ threads: [] })
  render(<WorkThreadSync refreshSessions={refresh} />)
  await tick(100)
  const signal = {
    type: 'tool.complete',
    session_id: 'tip',
    payload: { name: 'work_thread', tool_id: 'admit' }
  } as const
  act(() => emitGatewayEvent({ ...signal, connectionId: 'elsewhere' }))
  await tick(1)
  expect(request).toHaveBeenCalledTimes(1)
  act(() => emitGatewayEvent({ ...signal, connectionId: 'local' }))
  await tick(100)
  expect(refresh).toHaveBeenCalledTimes(1)
  expect($selectedStoredSessionId.get()).toBe('unrelated')
  expect($sessionResumeRequest.get()).toBeNull()
})

it('reveals an explicitly requested older title without undoing manual triage or opening it automatically', async () => {
  $sessions.set([row])
  $botChatSessionIds.set(new Set(['root']))
  const triage = { [sessionRowKey(row)]: { settledAt: 20 } }
  $sessionTriage.set(triage)
  request.mockResolvedValue({ threads: [{ ...worker, state: 'link', requested: true }] })
  render(<Chat id="root" />)
  const title = await screen.findByRole('button', { name: worker.title })
  expect($sessionTriage.get()).toEqual(triage)
  expect($sessionResumeRequest.get()).toBeNull()
  fireEvent.click(title)
  expect($sessionResumeRequest.get()).toMatchObject({ sessionId: row.id })
})
