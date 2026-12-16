// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import type { WritableAtom } from 'nanostores'
import { expect, it, vi } from 'vitest'

import { CanonicalDesktopProtocol } from '@/api/canonical-protocol'

import { cloudRequest, getCloudTarget, useCloudSession, useSessionWorkspace } from './cloud-workspace'
import { requestGatewayForAgent } from './gateway'
import { requestForOwnedSession } from './session-states'

vi.mock('./gateway', () => ({ requestGatewayForAgent: vi.fn() }))
vi.mock('./session-focus', async () => {
  const { atom } = await import('nanostores')

  return { $focusedSessionIsTile: atom(false), $focusedStoredSessionId: atom('tip') }
})
vi.mock('./session-states', async () => ({
  $focusedRuntimeId: (await import('nanostores')).atom<string | null>(null),
  $sessionStates: (await import('nanostores')).atom({
    runtime: { storedSessionId: 'tip' },
    home: { storedSessionId: 'home-tip' }
  }),
  requestForOwnedSession: vi.fn()
}))

const target = { backend: 'remote-example', base: 'main', label: 'Cloud test', repository: 'example/app' }
const info = { launch_request: { execution_target: target.backend }, terminal_backend: target.backend }

it('rejects a missing or downgraded cloud receipt before first submit and restores the bound session on resume', async () => {
  const protocol = new CanonicalDesktopProtocol()
  const params = { execution_target: target.backend, profile: 'alpha' }
  const snapshot = { info, session_id: 'runtime', stored_session_id: 'tip' }
  expect(() =>
    protocol.result('session.create', params, { ...snapshot, info: { terminal_backend: 'local' } })
  ).toThrow()
  protocol.result('session.resume', { profile: 'alpha' }, snapshot)
  const { $focusedRuntimeId } = await import('./session-states')
  const focus = $focusedRuntimeId as WritableAtom<string | null>
  focus.set('runtime')
  const { result } = renderHook(() => useCloudSession())
  expect(result.current).toEqual({ backend: target.backend, sessionId: 'runtime' })
  act(() => focus.set('other'))
  expect(result.current).toBeUndefined()
  act(() => focus.set('runtime'))
  await cloudRequest('runtime', { action: 'review' })
  expect(requestForOwnedSession).toHaveBeenCalledWith(
    'runtime',
    expect.any(Function),
    'session.workspace',
    { action: 'review', session_id: 'runtime' },
    expect.any(Number)
  )
  await expect(cloudRequest('other', { action: 'review' })).rejects.toThrow()
  act(() => {
    expect(() =>
      protocol.result('session.activate', {}, { ...snapshot, info: { terminal_backend: 'local' } })
    ).toThrow()
  })
  expect(result.current).toBeUndefined()
  await expect(cloudRequest('runtime', { action: 'review' })).rejects.toThrow()
  act(() => {
    protocol.result('session.resume', {}, snapshot)
  })
  expect(result.current).toEqual({ backend: target.backend, sessionId: 'runtime' })
})

it('only grants host access after a Local or legacy desktop receipt, never on a cached ID alone', async () => {
  const protocol = new CanonicalDesktopProtocol()

  const { result } = renderHook(() => useSessionWorkspace('home', 'home-tip', true))
  const resume = (receipt: Record<string, unknown>) =>
    act(() => {
      protocol.result('session.resume', {}, { session_id: 'home', stored_session_id: 'home-tip', info: receipt })
    })
  expect(result.current).toBeUndefined()
  resume({ terminal_backend: 'sandbox' })
  expect(result.current).toBeUndefined()
  resume({ launch_request: { source: 'gui' } })
  expect(result.current).toBeNull()
  await expect(cloudRequest('home', { action: 'review' })).rejects.toThrow()
  resume({})
  expect(result.current).toBeUndefined()
  resume({ terminal_backend: 'local' })
  expect(result.current).toBeNull()
})

it('routes discovery to the chosen connection and refuses ambiguous provider mappings', async () => {
  vi.mocked(requestGatewayForAgent)
    .mockResolvedValueOnce({ targets: [target] })
    .mockResolvedValueOnce({ targets: [target, target] })
  expect(await getCloudTarget('/project', 'alpha', 'owner')).toEqual(target)
  expect(requestGatewayForAgent).toHaveBeenCalledWith('owner', 'alpha', 'workspace.targets', {
    cwd: '/project',
    profile: 'alpha'
  })
  expect(await getCloudTarget('/project', 'alpha', 'owner')).toBeNull()
})
