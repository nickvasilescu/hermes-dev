import { act, cleanup, render, waitFor } from '@testing-library/react'
import type { MutableRefObject } from 'react'
import { useEffect } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { $activeGatewayProfile, $newChatProfile } from '@/store/profile'
import { $sessions, setCurrentCwd, setNewChatWorkspaceTarget } from '@/store/session'

import type { ClientSessionState } from '../../types'

import { useSessionActions } from './use-session-actions'
import type { SessionCreateOverrides } from './use-session-actions/create-overrides'

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  deleteSession: vi.fn(),
  getSession: vi.fn(),
  getAllSessionMessages: vi.fn(),
  getLatestSessionMessages: vi.fn(),
  listAllProfileSessions: vi.fn(),
  setApiRequestProfile: vi.fn(),
  setSessionArchived: vi.fn()
}))

vi.mock('@/store/profile', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ensureGatewayAgent: vi.fn().mockResolvedValue(undefined),
  ensureGatewayProfile: vi.fn().mockResolvedValue(undefined)
}))

vi.mock('@/store/gateway', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  requestGatewayForAgent: vi.fn(),
  requestGatewayForProfile: vi.fn(),
  retainGatewayForAgent: vi.fn(async () => () => undefined)
}))

vi.mock('@/components/pane-shell/tree/store', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  noteActiveTreeGroup: vi.fn(),
  revealTreePane: vi.fn()
}))

afterEach(() => {
  cleanup()
  $newChatProfile.set(null)
  $activeGatewayProfile.set('default')
  $sessions.set([])
  setCurrentCwd('')
  setNewChatWorkspaceTarget(undefined)
  vi.restoreAllMocks()
})

type Create = (overrides?: SessionCreateOverrides) => Promise<null | string>

interface HarnessProps {
  ensureSessionState: (sessionId: string, storedSessionId?: null | string) => ClientSessionState
  getRouteToken: () => string
  navigate: (...args: never[]) => unknown
  onReady: (create: Create) => void
  requestGateway: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
  selectedStoredSessionIdRef: MutableRefObject<null | string>
}

function Harness({
  ensureSessionState,
  getRouteToken,
  navigate,
  onReady,
  requestGateway,
  selectedStoredSessionIdRef
}: HarnessProps) {
  const ref = <T,>(value: T): MutableRefObject<T> => ({ current: value })

  const actions = useSessionActions({
    activeSessionId: null,
    activeSessionIdRef: ref<null | string>(null),
    busyRef: ref(false),
    creatingSessionRef: ref(false),
    ensureSessionState,
    getRouteToken,
    getRoutedStoredSessionId: () => null,
    navigate: navigate as never,
    requestGateway,
    resetViewSync: vi.fn(),
    routedSessionId: null,
    runtimeIdByStoredSessionIdRef: ref(new Map<string, string>()),
    selectedStoredSessionId: null,
    selectedStoredSessionIdRef,
    sessionStateByRuntimeIdRef: ref(new Map<string, ClientSessionState>()),
    syncSessionStateToView: vi.fn(),
    updateSessionState: () => ({}) as ClientSessionState
  })

  useEffect(() => {
    onReady(overrides => actions.createBackendSessionForSend('fix the flaky test', overrides))
  }, [actions, onReady])

  return null
}

// Enter on a new chat, then a jump to chat B while session.create runs.
async function createThenLeave(overrides?: SessionCreateOverrides) {
  const selectedStoredSessionIdRef: MutableRefObject<null | string> = { current: null }
  const navigate = vi.fn()
  const ensureSessionState = vi.fn(() => ({}) as ClientSessionState)
  let route = '/new::'

  const requestGateway = vi.fn(async <T,>(method: string): Promise<T> => {
    if (method === 'session.create') {
      route = '/stored-b::'
      selectedStoredSessionIdRef.current = 'stored-b'

      return { session_id: 'rt-new', stored_session_id: 'stored-new' } as T
    }

    return {} as T
  })

  let create: Create | null = null
  render(
    <Harness
      ensureSessionState={ensureSessionState}
      getRouteToken={() => route}
      navigate={navigate}
      onReady={fn => (create = fn)}
      requestGateway={requestGateway as HarnessProps['requestGateway']}
      selectedStoredSessionIdRef={selectedStoredSessionIdRef}
    />
  )
  await waitFor(() => expect(create).not.toBeNull())

  let runtimeId: null | string = null
  await act(async () => {
    runtimeId = await create!(overrides)
  })

  return { ensureSessionState, navigate, requestGateway, runtimeId, selectedStoredSessionIdRef }
}

it('keeps a new chat the user left mid-create and publishes it off screen', async () => {
  const onBackgrounded = vi.fn()
  const onComposerScopeAssigned = vi.fn()
  const run = await createThenLeave({ onBackgrounded, onComposerScopeAssigned })

  expect(run.runtimeId).toBe('rt-new')
  expect(run.requestGateway).not.toHaveBeenCalledWith('session.close', expect.anything())
  expect(onBackgrounded).toHaveBeenCalledWith('stored-new')
  expect(onComposerScopeAssigned).toHaveBeenCalledWith('stored-new')
  // Its row and runtime binding exist, so it runs in the sidebar...
  expect($sessions.get().map(session => session.id)).toContain('stored-new')
  expect(run.ensureSessionState).toHaveBeenCalledWith('rt-new', 'stored-new')
  // ...while the view stays on chat B, where the user went.
  expect(run.navigate).not.toHaveBeenCalled()
  expect(run.selectedStoredSessionIdRef.current).toBe('stored-b')
})

it('still closes the minted chat for a caller that cannot follow it off screen', async () => {
  const run = await createThenLeave()

  expect(run.runtimeId).toBeNull()
  expect(run.requestGateway).toHaveBeenCalledWith('session.close', { session_id: 'rt-new' })
  expect($sessions.get().map(session => session.id)).not.toContain('stored-new')
  expect(run.navigate).not.toHaveBeenCalled()
})
