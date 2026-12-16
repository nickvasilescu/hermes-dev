// @vitest-environment jsdom
import type * as PluginSdk from '@hermes/plugin-sdk'
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { rehydrateLiveSessionStatuses } from '@/app/contrib/hooks/use-background-sync'
import { StableNavigateProvider } from '@/app/stable-navigate'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { $pluginRecords } from '@/contrib/plugins-store'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $openBotChat, $pendingBotOpen } from '@/plugins/hermes-bots/bot-state'
import { $botAttention, $botMeta, $lastRoster, botRosterKey } from '@/plugins/hermes-bots/data'
import type * as RosterActions from '@/plugins/hermes-bots/roster-actions'
import { openRosterBot } from '@/plugins/hermes-bots/roster-actions'
import { botWorkspaceOwnerKey } from '@/plugins/hermes-bots/routing'
import type { RosterRow } from '@/plugins/hermes-bots/types'
import { $hiddenSidebarAgents, agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { clearClarifyRequest, setClarifyRequest } from '@/store/clarify'
import { planInboxSendAdvance, settleOpenInboxChat } from '@/store/inbox-advance'
import { jumpToInboxCard } from '@/store/inbox-jump'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $portalAgentPhotos } from '@/store/portal-agent-avatar'
import { clearApprovalRequest, setApprovalRequest } from '@/store/prompts'
import { $selectedStoredSessionId, $sessions, $unreadFinishedSessionIds } from '@/store/session'
import { setSessionsWaitingOnCard } from '@/store/session-card-wait'
import { $botChatScopes, $sessionStates, $sessionTiles, clearAllSessionStates } from '@/store/session-states'
import { clearDeviceConsent, parkDeviceConsent } from '@/store/user-device'
import { stubMenuDomApis } from '@/test/jsdom'
import { makeSessionInfo } from '@/test/session-info'
import type { SessionInfo } from '@/types/hermes'

import { PortalInboxHead, PortalInboxList } from './portal-inbox'

const configure = vi.hoisted(() => vi.fn(async () => ({ applied: { ui_meta: true } })))

vi.mock('@hermes/plugin-sdk', async importOriginal => {
  const sdk = await importOriginal<typeof PluginSdk>()

  return {
    ...sdk,
    host: {
      ...sdk.host,
      requestProfile: async (_route: unknown, method: string) =>
        method === 'profiles.configure' ? configure() : { profiles: [{ name: 'default' }, { name: 'writer' }] }
    }
  }
})

vi.mock('@/plugins/hermes-bots/roster-actions', async importOriginal => ({
  ...(await importOriginal<typeof RosterActions>()),
  openRosterBot: vi.fn(async () => true)
}))

const hermes: RosterRow = { connectionId: 'local', name: 'default', sourceScoped: true }
const remote: RosterRow = { connectionId: 'lab', connectionLabel: 'Lab', name: 'default', sourceScoped: true }
const other: RosterRow = { connectionId: 'local', name: 'writer', sourceScoped: true }
const resume = vi.fn()
const pins = () => screen.getByRole('group', { name: 'Pinned agents' })

beforeEach(() => {
  stubMenuDomApis()
  $pluginRecords.set({ 'hermes-bots': { id: 'hermes-bots', kind: 'bundled', name: 'Bot Mode', status: 'loaded' } })
})

afterEach(() => {
  cleanup()
  clearNotifications()
  clearAllSessionStates()
  $botChatScopes.set({})
  $sessionTiles.set([])
  setSessionsWaitingOnCard([])
  $portalAgentPhotos.set({})
  $lastRoster.set([])
  $hiddenSidebarAgents.set([])
  $botMeta.set({})
  $openBotChat.set(null)
  $pendingBotOpen.set(null)
  $botAttention.set({})
  $selectedStoredSessionId.set(null)
  $unreadFinishedSessionIds.set([])
  $pluginRecords.set({})
  vi.clearAllMocks()
})

it('keeps a busy background card actionable across parallel work and partial settlement', () => {
  const row = makeSessionInfo({ id: 'stored', title: 'Work', profile: 'default', connection_id: 'local' })
  const poll = (status: 'waiting' | 'working' | 'idle') =>
    rehydrateLiveSessionStatuses({ sessions: [{ id: 'rt', session_key: row.id, status }] })
  poll('working')
  render(<Inbox rows={[row]} />)
  expect(screen.getByText('Working')).toBeTruthy()
  try {
    act(() => {
      parkDeviceConsent({
        agent: {},
        sessionId: 'rt',
        requestId: 'mac',
        tool: 'terminal',
        summary: 'Read',
        detail: '',
        toolCallId: null
      })
      $sessionStates.set({ rt: { ...$sessionStates.get().rt, needsInput: true } })
    })
    expect(screen.getByText('Needs you')).toBeTruthy()
    act(() => poll('working'))
    expect(screen.queryByText('Working')).toBeNull()
    fireEvent.click(screen.getByText('Needs you'))
    expect(resume).toHaveBeenCalledWith('stored', row)
    act(() => {
      setApprovalRequest({ sessionId: 'rt', command: 'pwd', description: 'Read', requestId: 'cmd' })
      clearDeviceConsent('mac')
    })
    expect(screen.getByText('Needs you')).toBeTruthy()
    act(() => {
      setClarifyRequest({
        sessionId: 'rt',
        requestId: 'q',
        questions: [{ qid: 'a', question: 'Which?', choices: null, multiSelect: false }]
      })
      clearApprovalRequest('rt', 'cmd')
      clearClarifyRequest('old', 'rt')
    })
    expect(screen.getByText('Needs you')).toBeTruthy()
    act(() => clearClarifyRequest('q', 'rt'))
    expect(screen.getByText('Working')).toBeTruthy()
    act(() => poll('waiting'))
    expect(screen.getByText('Needs you')).toBeTruthy()
    act(() => poll('idle'))
    expect(screen.queryByText('Needs you')).toBeNull()
  } finally {
    cleanup()
    clearDeviceConsent('mac')
    clearApprovalRequest('rt')
    clearClarifyRequest('q', 'rt')
  }
})

it('retires the last card immediately and fences a late waiting snapshot', () => {
  const row = makeSessionInfo({ id: 'stored', title: 'Pending' })
  const session = { id: 'rt', session_key: 'stored', status: 'waiting' as const }
  rehydrateLiveSessionStatuses({ sessions: [session] })
  const snapshot = $sessionStates.get()
  setApprovalRequest({ sessionId: 'rt', command: 'pwd', description: 'Read', requestId: 'cmd' })
  render(<Inbox rows={[row]} />)
  expect(screen.getByText('Needs you')).toBeTruthy()
  act(() => clearApprovalRequest('rt', 'cmd'))
  expect(screen.queryByText('Needs you')).toBeNull()
  act(() => rehydrateLiveSessionStatuses({ sessions: [session] }, Date.now(), 'default', snapshot))
  expect(screen.getByText('Working')).toBeTruthy()
})

it('routes a lineage wait only to its own machine without moving either card', () => {
  const rows = ['local', 'lab'].map(connection_id =>
    makeSessionInfo({
      connection_id,
      profile: 'default',
      id: 'tip',
      _lineage_ids: ['root', 'tip'],
      title: connection_id
    })
  )
  const previous = $sessions.get()
  $sessions.set(rows)
  $sessionStates.set({
    rt: { ...createClientSessionState('root'), busy: true, owner: { connectionId: 'lab', profile: 'default' } }
  })
  try {
    const { container } = render(<Inbox rows={rows} />)
    const cards = () => [...container.querySelectorAll('.portal-inbox-card')]
    const order = cards()
    act(() => setApprovalRequest({ sessionId: 'rt', command: 'pwd', description: 'Read', requestId: 'cmd' }))
    expect(screen.queryAllByText('Needs you')).toHaveLength(1)
    expect(cards()).toEqual(order)
    fireEvent.click(screen.getByText('Needs you'))
    expect(resume).toHaveBeenCalledWith('tip', rows[1])
  } finally {
    cleanup()
    clearApprovalRequest('rt')
    $sessions.set(previous)
  }
})

type ListProps = ComponentProps<typeof PortalInboxList>['listProps']

function Inbox({
  rows = [],
  activeSessionId = null,
  searching = false,
  triage
}: {
  rows?: SessionInfo[]
  activeSessionId?: null | string
  searching?: boolean
  triage?: ListProps['triage']
}) {
  const listProps: ListProps = {
    activeSessionId,
    ambiguousIds: new Set(),
    onResumeSession: resume,
    pinnedIds: new Set(),
    triage,
    onArchiveSession: vi.fn(),
    onBranchSession: vi.fn(),
    onDeleteSession: vi.fn(),
    onUpdate: vi.fn()
  }

  return (
    <MemoryRouter>
      <StableNavigateProvider>
        <RootTooltipProvider>
          <PortalInboxHead onNewChat={vi.fn()} pending={false} query="" setQuery={vi.fn()} />
          <PortalInboxList
            listProps={listProps}
            pinned={[]}
            rows={rows}
            searching={searching}
            settled={[]}
            snoozed={[]}
          />
        </RootTooltipProvider>
      </StableNavigateProvider>
    </MemoryRouter>
  )
}

it('offers only the local default before its first chat, even with a newer work session', () => {
  const first = { ...hermes, last_session: { id: 'work', title: 'Ship the app' } }
  $lastRoster.set([remote, first, other])
  render(<Inbox />)

  const button = within(pins()).getByRole('button')
  expect(button.textContent).toBe('Hermes')
  expect(button.querySelector('[data-slot="agent-orb"]')).not.toBeNull()
  expect(screen.getByText('All clear.')).toBeTruthy()
  expect(openRosterBot).not.toHaveBeenCalled()
  fireEvent.click(button)
  expect(openRosterBot).toHaveBeenCalledWith(first, { label: 'Hermes' })
  expect(resume).not.toHaveBeenCalled()
  expect($botMeta.get()).toEqual({})
})

it('can unpin the implicit default, recover an empty shelf and share changes with the Agents menu', async () => {
  $lastRoster.set([hermes, other])
  $botMeta.set({ 'local::writer': { title: 'Editor' } })
  const view = render(<Inbox />)
  const manage = () =>
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Manage pinned agents' }), { button: 0 })
  const checkbox = (name: string) => screen.getByRole('menuitemcheckbox', { name })

  manage()
  expect(checkbox('Hermes').getAttribute('aria-checked')).toBe('true')
  expect(checkbox('Editor').getAttribute('aria-checked')).toBe('false')
  fireEvent.click(checkbox('Hermes'))
  await waitFor(() => expect($botMeta.get()['local::default']?.pinned).toBe(false))
  view.unmount()
  render(<Inbox />)
  expect(screen.queryByRole('group', { name: 'Pinned agents' })).toBeNull()
  manage()
  fireEvent.click(checkbox('Editor'))
  await waitFor(() => expect($botMeta.get()['local::writer']).toMatchObject({ title: 'Editor', pinned: true }))
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  expect(within(pins()).getByRole('button').textContent).toBe('Editor')
  act(() => $botMeta.set({ ...$botMeta.get(), 'local::default': { pinned: true } }))
  expect(
    within(pins())
      .getAllByRole('button')
      .map(button => button.textContent)
  ).toEqual(['Hermes', 'Editor'])
  expect(openRosterBot).not.toHaveBeenCalled()
})

it('replaces only the pinned Bot Chat, leaving the work list and shortcuts intact, and restores it on unpin', () => {
  const bot = { ...hermes, canonical_session: { id: 'root', resolved_id: 'tip', last_active: 300 } }
  $lastRoster.set([bot, { ...other, canonical_session: { id: 'edit', last_active: 30 } }])
  const work = (id: string, started: number) =>
    makeSessionInfo({ connection_id: 'local', id, profile: 'default', started_at: started, title: id })
  const rows = [work('older', 60), work('newer', 90)]
  const { container } = render(<Inbox rows={rows} />)
  const titles = () => [...container.querySelectorAll('.portal-inbox-title')].map(button => button.textContent)

  expect(titles()).toEqual(['newer', 'older', 'Bot Chat'])
  jumpToInboxCard(1)
  expect(resume).toHaveBeenCalledWith('newer', rows[1])
  fireEvent.click(within(pins()).getByRole('button'))
  expect(openRosterBot).toHaveBeenCalledWith(bot, { label: 'Hermes' })
  act(() => $botMeta.set({ 'local::default': { pinned: false } }))
  expect(titles()).toEqual(['Bot Chat', 'newer', 'older', 'Bot Chat'])
  fireEvent.click(screen.getByRole('button', { name: 'Hermes · Bot Chat' }))
  expect(openRosterBot).toHaveBeenLastCalledWith(bot, { label: 'Hermes' })
  expect(openRosterBot).toHaveBeenCalledTimes(2)
})

it('follows the canonical chat through a new open and compression, not a side chat owned by the same agent', () => {
  $lastRoster.set([hermes])
  render(<Inbox />)
  const button = within(pins()).getByRole('button')
  const key = botRosterKey(hermes)
  act(() => $pendingBotOpen.set({ generation: 1, key }))
  expect(button.getAttribute('aria-busy')).toBe('true')
  fireEvent.click(button)
  expect(openRosterBot).not.toHaveBeenCalled()
  act(() => {
    $pendingBotOpen.set(null)
    $openBotChat.set({ key, openedRegistryId: 'root', openedSessionId: 'opened' })
    $selectedStoredSessionId.set('opened')
  })
  expect(button.getAttribute('aria-current')).toBe('page')
  act(() => {
    $lastRoster.set([{ ...hermes, canonical_session: { id: 'root', resolved_id: 'tip' } }])
    $openBotChat.set(null)
    $selectedStoredSessionId.set('work')
    $unreadFinishedSessionIds.set(['work'])
  })
  expect(button.hasAttribute('aria-current')).toBe(false)
  expect(button.hasAttribute('aria-description')).toBe(false)
  act(() => $unreadFinishedSessionIds.set(['tip']))
  expect(button.getAttribute('aria-description')).toBe('Unread')
  act(() => $sessionStates.set({ runtime: { ...createClientSessionState('tip'), busy: true } }))
  expect(button.getAttribute('aria-description')).toBe('Working')
  act(() => setSessionsWaitingOnCard(['runtime']))
  expect(button.getAttribute('aria-description')).toBe('Needs your input')
  act(() => {
    setSessionsWaitingOnCard([])
    clearAllSessionStates()
  })
  act(() => $botAttention.set({ [key]: { at: 123, message: '', reason: 'provider_quota_limit' } }))
  expect(button.getAttribute('aria-description')).toBe('Quota or balance exhausted')
  act(() => {
    $botAttention.set({})
    $unreadFinishedSessionIds.set([])
    $selectedStoredSessionId.set('tip')
  })
  expect(button.getAttribute('aria-current')).toBe('page')
  expect(button.hasAttribute('aria-description')).toBe(false)
  act(() => $selectedStoredSessionId.set('root'))
  expect(button.getAttribute('aria-current')).toBe('page')
})

it('distinguishes same-name pins and scopes a colliding chat id to the opening owner', () => {
  const local = { ...hermes, connectionLabel: 'Local', canonical_session: { id: 'same' } }
  const lab = { ...remote, canonical_session: { id: 'same' } }
  $lastRoster.set([local, lab])
  $portalAgentPhotos.set({ default: 'hermes.png', 'lab:default': 'lab.png' })
  $botMeta.set({ 'lab::default': { pinned: true } })
  $selectedStoredSessionId.set('same')
  $openBotChat.set({ key: botRosterKey(lab), openedRegistryId: 'same' })
  $unreadFinishedSessionIds.set(['same'])
  render(<Inbox />)

  const buttons = within(pins()).getAllByRole('button')
  expect(buttons.map(button => button.querySelector('img')?.getAttribute('src'))).toEqual(['hermes.png', 'lab.png'])
  expect(buttons.map(button => button.getAttribute('aria-current'))).toEqual([null, 'page'])
  expect(buttons[0].hasAttribute('aria-description')).toBe(false)
  fireEvent.click(within(pins()).getByRole('button', { name: 'Hermes · Lab' }))
  expect(openRosterBot).toHaveBeenCalledWith(lab, { label: 'Hermes' })
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Manage pinned agents' }), { button: 0 })
  expect(screen.getAllByRole('menuitemcheckbox').map(item => item.textContent)).toEqual([
    'Hermes · Local',
    'Hermes · Lab'
  ])
})

it('respects visibility, lists the owner before its alias and stays out of search results', () => {
  $lastRoster.set([
    { ...hermes, name: 'alias', targetProfile: 'default' },
    hermes,
    remote,
    other,
    { name: 'offline', ghost: true },
    { name: 'removed', sourceScoped: true },
    { name: 'gone', sourceMissing: true },
    { name: 'unserved', unserved: true }
  ])
  $botMeta.set({
    'local::alias': { pinned: true },
    'local::writer': { hidden: true, pinned: true },
    'lab::default': { pinned: true }
  })
  $hiddenSidebarAgents.set([agentSidebarKey({ connectionId: 'lab', profile: 'default' })])
  const { rerender } = render(<Inbox />)
  expect(within(pins()).getByRole('button').textContent).toBe('Hermes')
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Manage pinned agents' }), { button: 0 })
  expect(screen.getByRole('menuitemcheckbox').textContent).toBe('Hermes')
  fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' })
  rerender(<Inbox searching />)
  expect(screen.queryByRole('group', { name: 'Pinned agents' })).toBeNull()
  expect(screen.getByText('No matches')).toBeTruthy()
  act(() => $pluginRecords.set({}))
  rerender(<Inbox />)
  expect(screen.queryByRole('group', { name: 'Pinned agents' })).toBeNull()
  expect(screen.queryByRole('button', { name: 'Manage pinned agents' })).toBeNull()
})

it('suppresses leaked registry and tip rows only for their owner, never a work thread on another machine', () => {
  $lastRoster.set([{ ...hermes, canonical_session: { id: 'root', resolved_id: 'tip' } }])
  const row = (connection_id: string, id: string, title: string) =>
    makeSessionInfo({ connection_id, id, profile: 'default', started_at: 85, title })
  const twin = row('lab', 'tip', 'Independent work')
  render(<Inbox rows={[row('local', 'root', 'Bot Chat'), twin, row('local', 'tip', 'Bot Chat')]} />)

  expect(screen.queryAllByText('Bot Chat')).toHaveLength(0)
  jumpToInboxCard(1)
  expect(resume).toHaveBeenCalledWith('tip', twin)
  act(() => $botMeta.set({ 'local::default': { pinned: false } }))
  expect(screen.getAllByText('Bot Chat')).toHaveLength(1)
})

it('restores the original shelf and the correct Bot Mode route on unpin, including same-id owners', () => {
  const local = { ...hermes, canonical_session: { id: 'shared', title: 'Local main' } }
  const lab = { ...remote, canonical_session: { id: 'shared', title: 'Lab main' } }
  $lastRoster.set([local, lab])
  const triage: ListProps['triage'] = {
    stateOf: row => (row.connection_id === 'local' ? 'snoozed' : 'settled'),
    snoozedUntilOf: () => undefined,
    settle: vi.fn(),
    unsettle: vi.fn(),
    snooze: vi.fn(),
    unsnooze: vi.fn()
  }
  render(<Inbox triage={triage} />)
  expect(screen.queryByText('Snoozed')).toBeNull()
  expect(screen.getByText('Settled')).toBeTruthy()
  act(() => $botMeta.set({ 'local::default': { pinned: false } }))
  fireEvent.click(screen.getByText('Snoozed'))
  fireEvent.click(screen.getByText('Local main'))
  expect(openRosterBot).toHaveBeenLastCalledWith(local, expect.anything())
  fireEvent.click(screen.getByText('Settled'))
  fireEvent.click(screen.getByText('Lab main'))
  expect(openRosterBot).toHaveBeenLastCalledWith(lab, expect.anything())
  expect(resume).not.toHaveBeenCalled()
  expect(triage.unsnooze).not.toHaveBeenCalled()
  expect(triage.unsettle).not.toHaveBeenCalled()
})

it('keeps the first open and a hidden canonical chat out of the work list during a roster refresh', () => {
  const local = { name: 'default' }
  $lastRoster.set([local, { ...other, canonical_session: { id: 'hidden' } }])
  $botMeta.set({ 'local::writer': { hidden: true, pinned: true } })
  const rows = [
    makeSessionInfo({ id: 'hidden', profile: 'writer', title: 'Bot Chat' }),
    makeSessionInfo({ id: 'created', profile: 'default', title: 'Bot Chat' })
  ]
  const { rerender } = render(<Inbox />)
  act(() => {
    $openBotChat.set({ key: botRosterKey(local), openedRegistryId: 'created' })
    $selectedStoredSessionId.set('created')
  })
  rerender(<Inbox rows={rows} />)
  expect(within(pins()).getByRole('button').getAttribute('aria-current')).toBe('page')
  expect(screen.queryAllByText('Bot Chat')).toHaveLength(0)
  expect(screen.getByText('All clear.')).toBeTruthy()
  jumpToInboxCard(1)
  expect(resume).not.toHaveBeenCalled()
  expect(openRosterBot).not.toHaveBeenCalled()
  act(() => $botMeta.set({ ...$botMeta.get(), default: { pinned: false } }))
  fireEvent.click(screen.getByRole('button', { name: 'Hermes · Bot Chat' }))
  expect(openRosterBot).toHaveBeenCalledWith(local, { label: 'Hermes' })
})

it('keeps the focused pin out of number, send and settle shortcuts even with a same-id work card', () => {
  $lastRoster.set([{ ...hermes, canonical_session: { id: 'shared' } }])
  $openBotChat.set({ key: botRosterKey(hermes), openedRegistryId: 'shared' })
  $selectedStoredSessionId.set('shared')
  const twin = makeSessionInfo({ connection_id: 'lab', id: 'shared', started_at: 30, title: 'Independent work' })
  const next = makeSessionInfo({ id: 'next', started_at: 10, title: 'Next' })
  const triage: ListProps['triage'] = {
    stateOf: () => null,
    snoozedUntilOf: () => undefined,
    settle: vi.fn(),
    unsettle: vi.fn(),
    snooze: vi.fn(),
    unsnooze: vi.fn()
  }
  const { container } = render(<Inbox activeSessionId="shared" rows={[twin, next]} triage={triage} />)
  expect(within(pins()).getByRole('button').getAttribute('aria-current')).toBe('page')
  expect(container.querySelectorAll('[aria-current="page"]')).toHaveLength(1)
  expect(planInboxSendAdvance()).toBeNull()
  expect(settleOpenInboxChat()).toBe(false)
  expect(triage.settle).not.toHaveBeenCalled()
  jumpToInboxCard(1)
  expect(resume).toHaveBeenCalledWith('shared', twin)
})

it('reports a local-only pin rather than a successful sync when a gateway refuses the write', async () => {
  configure.mockResolvedValueOnce({ applied: { ui_meta: false } })
  $lastRoster.set([other])
  render(<Inbox />)
  fireEvent.pointerDown(screen.getByRole('button', { name: 'Manage pinned agents' }), { button: 0 })
  fireEvent.click(screen.getByRole('menuitemcheckbox'))
  await waitFor(() => expect($notifications.get().length).toBeGreaterThan(0))
  expect($botMeta.get()['local::writer']?.pinned).toBe(true)
  expect($notifications.get().at(0)).toMatchObject({
    kind: 'warning',
    message: 'Pin changed on this device only. Sync failed.'
  })
})

it('tracks main and tiled canonical chats after the open claim clears and before a roster poll', () => {
  const scope = {
    workspaceMode: 'bots' as const,
    workspaceOwnerKey: botWorkspaceOwnerKey(hermes),
    workspaceTabTitle: 'Bot Chat'
  }
  $lastRoster.set([hermes, remote])
  $botMeta.set({ 'lab::default': { pinned: true } })
  $botChatScopes.set({ main: scope })
  $sessionTiles.set([
    { ...scope, storedSessionId: 'split', workspaceOwnerKey: botWorkspaceOwnerKey(remote) },
    { ...scope, storedSessionId: 'not-main', workspaceTabTitle: 'Team' }
  ])
  $selectedStoredSessionId.set('main')
  render(<Inbox />)
  const selected = () =>
    within(pins())
      .getAllByRole('button')
      .map(button => button.getAttribute('aria-current'))
  expect(selected()).toEqual(['page', null])
  act(() => $selectedStoredSessionId.set('split'))
  expect(selected()).toEqual([null, 'page'])
  act(() => $selectedStoredSessionId.set('not-main'))
  expect(selected()).toEqual([null, null])
})
