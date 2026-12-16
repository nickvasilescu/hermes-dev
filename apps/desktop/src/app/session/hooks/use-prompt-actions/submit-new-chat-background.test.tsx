import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { en } from '@/i18n/en'
import { createClientSessionState } from '@/lib/chat-runtime'
import { captureCompareWorkspace, newChatCloudScope, setNewChatCloudPick } from '@/store/new-chat-worktree-cloud'
import { $activeGatewayProfile } from '@/store/profile'
import { $connection, $sessions } from '@/store/session'
import { $sessionStates } from '@/store/session-states'

import type { SessionCreateOverrides } from '../use-session-actions/create-overrides'
import { buildSendSessionCreate } from '../use-session-actions/pending-project-create'

import { useSubmitPrompt } from './submit'
import type { GatewayRequest } from './utils'

vi.mock('@/store/gateway', async original => ({
  ...(await original<Record<string, unknown>>()),
  retainGatewayForSessionTurn: vi.fn(async () => () => undefined)
}))

type ClientSessionState = ReturnType<typeof createClientSessionState>

beforeEach(() => {
  window.localStorage.clear()
  $sessions.set([])
  $sessionStates.set({})
  $connection.set(null)
  $activeGatewayProfile.set('default')
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

// The user's Enter on a new chat, then an immediate jump to chat B while the chat is still being
// created: the words must reach the chat they were typed for, never B and never nowhere.
function newChatSend(create: (overrides: SessionCreateOverrides, view: View) => Promise<null | string>) {
  const states = new Map<string, ClientSessionState>()
  const storedFor = new Map<string, null | string | undefined>()

  const view: View = {
    activeSessionIdRef: { current: null },
    selectedStoredSessionIdRef: { current: null },
    route: '/new',
    leaveToChatB() {
      this.activeSessionIdRef.current = 'rt-b'
      this.selectedStoredSessionIdRef.current = 'stored-b'
      this.route = '/stored-b'
    }
  }

  const requestGateway = vi.fn(async (method: string, params?: Record<string, unknown>) =>
    method === 'prompt.submit'
      ? ({ admission_id: params?.submission_id, session_id: params?.session_id, status: 'started' } as never)
      : ({} as never)
  )

  const deps = {
    activeSessionIdRef: view.activeSessionIdRef,
    selectedStoredSessionIdRef: view.selectedStoredSessionIdRef,
    busyRef: { current: false },
    copy: en.desktop,
    createBackendSessionForSend: vi.fn((_preview: null | string, overrides: SessionCreateOverrides) =>
      create(overrides, view)
    ),
    getRoutedStoredSessionId: () => null,
    getRuntimeIdForStoredSession: (stored: string) => ({ 'stored-b': 'rt-b', 'stored-new': 'rt-new' })[stored] ?? null,
    getRouteToken: () => `${view.route}::`,
    requestGateway: requestGateway as GatewayRequest,
    runtimeIdByStoredSessionIdRef: { current: new Map<string, string>() },
    resumeStoredSession: vi.fn(),
    syncAttachmentsForSubmit: vi.fn(async (sessionId: string) => ({ sessionId, attachments: [] })),
    updateSessionState: vi.fn(
      (sid: string, updater: (s: ClientSessionState) => ClientSessionState, stored?: null | string) => {
        const next = updater(states.get(sid) ?? createClientSessionState())
        states.set(sid, next)
        storedFor.set(sid, stored)

        return next
      }
    )
  }

  const { result } = renderHook(() => useSubmitPrompt(deps as never))
  const submits = () => requestGateway.mock.calls.filter(([method]) => method === 'prompt.submit')

  return { deps, result, states, storedFor, submits, view }
}

interface View {
  activeSessionIdRef: { current: null | string }
  selectedStoredSessionIdRef: { current: null | string }
  route: string
  leaveToChatB: () => void
}

function userText(state: ClientSessionState | undefined): string[] {
  return (state?.messages ?? [])
    .filter(message => message.role === 'user')
    .flatMap(message => message.parts.map(part => ('text' in part ? part.text : '')))
}

it('rejects a comparison whose primary create moved to a different folder during submit', async () => {
  const cwd = '/work/app'
  const { key } = newChatCloudScope(cwd, null, 'default')
  setNewChatCloudPick(key, { backend: 'cloud-test', base: 'main', label: 'Cloud', repository: 'example/app' })
  const compareWorkspace = captureCompareWorkspace(cwd, null, 'default')
  setNewChatCloudPick(key, null)
  const send = newChatSend(async overrides => {
    await buildSendSessionCreate('', null, 'default', false, 'create-primary', overrides.compareWorkspace)

    return 'rt-wrong-folder'
  })

  await act(async () => {
    expect(await send.result.current('compare', { compareWorkspace, composerScope: null })).toBe(false)
  })
  expect(send.deps.createBackendSessionForSend).toHaveBeenCalledOnce()
  expect(send.submits()).toEqual([])
})

it('a chat whose view the user left mid-create still gets the first message, in the background', async () => {
  const send = newChatSend(async (overrides, view) => {
    view.leaveToChatB()
    // createBackendSessionForSend saw the drift and published the chat off screen.
    overrides.onComposerScopeAssigned?.('stored-new')
    overrides.onBackgrounded?.('stored-new')

    return 'rt-new'
  })

  await act(async () => {
    expect(await send.result.current('fix the flaky test')).toBe(true)
  })

  expect(send.submits()).toHaveLength(1)
  expect(send.submits()[0][1]).toMatchObject({ session_id: 'rt-new', text: 'fix the flaky test' })
  expect(userText(send.states.get('rt-new'))).toEqual(['fix the flaky test'])
  expect(send.storedFor.get('rt-new')).toBe('stored-new')
  // Chat B, where the user went, is untouched.
  expect(send.states.has('rt-b')).toBe(false)
  expect(send.view.activeSessionIdRef.current).toBe('rt-b')
  expect(send.view.selectedStoredSessionIdRef.current).toBe('stored-b')
})

it('a switch in the create tail (after the chat was published) still delivers to the new chat', async () => {
  const send = newChatSend(async (overrides, view) => {
    view.activeSessionIdRef.current = 'rt-new'
    view.selectedStoredSessionIdRef.current = 'stored-new'
    view.route = '/stored-new'
    overrides.onComposerScopeAssigned?.('stored-new')
    // The user moves on during the create's last await (title / YOLO apply).
    view.leaveToChatB()

    return 'rt-new'
  })

  await act(async () => {
    expect(await send.result.current('second thought')).toBe(true)
  })

  expect(send.submits().map(([, params]) => params?.session_id)).toEqual(['rt-new'])
  expect(userText(send.states.get('rt-new'))).toEqual(['second thought'])
  expect(send.states.has('rt-b')).toBe(false)
})

it('a switch after the chat exists (attachments step) detaches the send instead of dropping it', async () => {
  const send = newChatSend(async (overrides, view) => {
    view.activeSessionIdRef.current = 'rt-new'
    view.selectedStoredSessionIdRef.current = 'stored-new'
    view.route = '/stored-new'
    overrides.onComposerScopeAssigned?.('stored-new')

    return 'rt-new'
  })

  send.deps.syncAttachmentsForSubmit.mockImplementation(async (sessionId: string) => {
    send.view.leaveToChatB()

    return { sessionId, attachments: [] }
  })

  await act(async () => {
    expect(await send.result.current('ship it')).toBe(true)
  })

  expect(send.submits().map(([, params]) => params?.session_id)).toEqual(['rt-new'])
  expect(userText(send.states.get('rt-new'))).toEqual(['ship it'])
})

it('a send into an existing chat still aborts when the user leaves it mid-send', async () => {
  const send = newChatSend(async () => null)
  send.view.activeSessionIdRef.current = 'rt-a'
  send.view.selectedStoredSessionIdRef.current = 'stored-a'
  send.view.route = '/stored-a'
  send.deps.runtimeIdByStoredSessionIdRef.current.set('stored-a', 'rt-a')
  send.deps.getRuntimeIdForStoredSession = (stored: string) =>
    ({ 'stored-a': 'rt-a', 'stored-b': 'rt-b' })[stored] ?? null
  send.deps.syncAttachmentsForSubmit.mockImplementation(async (sessionId: string) => {
    send.view.leaveToChatB()

    return { sessionId, attachments: [] }
  })

  const { result } = renderHook(() => useSubmitPrompt(send.deps as never))

  await act(async () => {
    expect(await result.current('hello a')).toBe(false)
  })

  expect(send.deps.createBackendSessionForSend).not.toHaveBeenCalled()
  expect(send.submits()).toEqual([])
})
