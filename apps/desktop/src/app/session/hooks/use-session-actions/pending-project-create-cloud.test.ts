// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { CanonicalDesktopProtocol } from '@/api/canonical-protocol'
import {
  $newChatCloudPicks,
  captureCompareWorkspace,
  newChatCloudScope,
  setNewChatCloudPick
} from '@/store/new-chat-worktree-cloud'
import { $newChatProfile } from '@/store/profile'
import { $currentCwdExplicit } from '@/store/session'

import { startCompareChat } from '../use-prompt-actions/compare-chat'

import { buildNewSessionTileCreate, buildSendSessionCreate } from './pending-project-create'

const { getCloudTarget, provision, request } = vi.hoisted(() => ({
  getCloudTarget: vi.fn(),
  provision: vi.fn(async (cwd: string) => `${cwd}/.worktrees/chat`),
  request: vi.fn()
}))

vi.mock('@/store/cloud-workspace', () => ({ getCloudTarget }))
vi.mock('@/store/new-chat-worktree', async original => ({
  ...(await original<object>()),
  provisionNewChatWorktree: provision
}))
vi.mock('@/store/profile', async original => ({
  ...(await original<object>()),
  ensureGatewayAgent: vi.fn(),
  ensureGatewayProfile: vi.fn()
}))
vi.mock('@/store/gateway', async original => ({
  ...(await original<object>()),
  requestGatewayForAgent: request,
  retainGatewayForAgent: async () => () => undefined
}))

const cwd = '/work/acme/'
const route = { connectionId: 'west', profile: 'door', targetProfile: 'dev' }
const target = { backend: 'test-sandbox', base: 'origin/release', label: 'Cloud VM', repository: 'org/acme' }
const expected = {
  cwd,
  cwd_explicit: true,
  execution_target: target.backend,
  execution_repository: target.repository,
  execution_base: target.base,
  profile: 'dev'
}
const send = () => buildSendSessionCreate(cwd, route, 'door', false, 'first-send')
const tile = () => buildNewSessionTileCreate(cwd, route, 'door', undefined, null, 'sessions')
const compare = () =>
  startCompareChat(
    {
      attachments: [],
      compareWorkspace: captureCompareWorkspace(cwd, route, 'door'),
      cwd,
      label: 'Other',
      model: { model: 'other', provider: 'custom' },
      profile: 'door',
      route,
      text: 'Compare this'
    },
    { requestGateway: vi.fn(), updateSessionState: vi.fn(), uploadAttachment: vi.fn() }
  )

beforeEach(() => {
  $currentCwdExplicit.set(false)
  setNewChatCloudPick(newChatCloudScope('/work/acme', route, 'door').key, target)
  getCloudTarget.mockReset().mockResolvedValue(target)
  request.mockReset()
  provision.mockClear()
})

afterEach(() => {
  $newChatCloudPicks.set({})
  $newChatProfile.set(null)
})

it('ships the exact host project and a freshly verified backend, even when Compare forces worktrees', async () => {
  const workspace = captureCompareWorkspace(cwd, route, 'door')
  $newChatCloudPicks.set({})
  const { params } = await buildSendSessionCreate(cwd, route, 'door', false, 'first-send', workspace)
  const frame = new CanonicalDesktopProtocol().prepare('session.create', params)
  expect(frame).toMatchObject({ ...expected, request_id: 'first-send', source: 'gui' })
  expect(getCloudTarget).toHaveBeenCalledExactlyOnceWith(cwd, 'dev', 'west')
  expect(provision).not.toHaveBeenCalled()
})

it('stops the primary comparison before local provisioning when the folder or owner changes', async () => {
  const workspace = captureCompareWorkspace(cwd, route, 'door')
  for (const [folder, owner] of [
    ['/other', route],
    [cwd, { ...route, connectionId: 'east' }],
    [cwd, { ...route, targetProfile: 'ops' }]
  ] as const) {
    await expect(buildSendSessionCreate(folder, owner, 'door', false, 'first-send', workspace)).rejects.toThrow(
      /workspace changed/i
    )
  }
  expect(getCloudTarget).not.toHaveBeenCalled()
  expect(provision).not.toHaveBeenCalled()
})

it('does not adopt a later cloud pick for a comparison submitted in a worktree', async () => {
  $newChatCloudPicks.set({})
  const workspace = captureCompareWorkspace(cwd, route, 'door')
  setNewChatCloudPick(workspace.scopeKey, target)
  const { params } = await buildSendSessionCreate(cwd, route, 'door', false, 'first-send', workspace)

  expect(params).not.toHaveProperty('execution_target')
  expect(provision).toHaveBeenCalledExactlyOnceWith(cwd, route, 'dev', workspace)
  expect(getCloudTarget).not.toHaveBeenCalled()
})

it('honors the cloud pick when a project opens as a tile', async () => {
  const { params } = await tile()
  expect(params).toMatchObject(expected)
  expect(getCloudTarget).toHaveBeenCalledExactlyOnceWith(cwd, 'dev', 'west')
  expect(provision).not.toHaveBeenCalled()
})

it('uses the same profile as the create when a legacy tile has no explicit owner', async () => {
  setNewChatCloudPick(newChatCloudScope(cwd, null, 'default').key, target)
  $newChatProfile.set('ops')
  const { params } = await buildNewSessionTileCreate(cwd, null, undefined, undefined, null, 'sessions')
  expect(params.profile).toBe('ops')
  expect(params).not.toHaveProperty('execution_target')
  expect(getCloudTarget).not.toHaveBeenCalled()
})

it('submits a background comparison on the confirmed cloud runtime and the captured owner', async () => {
  const protocol = new CanonicalDesktopProtocol()
  request
    .mockImplementationOnce(async (_connection, _profile, method, params) => {
      const frame = protocol.prepare(method, params)
      expect(frame).toMatchObject({ ...expected, model: 'other', source: 'gui' })

      return protocol.result(method, frame, {
        info: { launch_request: expected, terminal_backend: target.backend },
        session_id: 'cloud-runtime',
        stored_session_id: 'cloud-chat'
      })
    })
    .mockImplementationOnce(async (_connection, _profile, _method, params) => ({
      admission_id: params.submission_id,
      status: 'started'
    }))

  await expect(compare()).resolves.toBe('cloud-chat')
  expect(request.mock.calls[1].slice(0, 4)).toEqual([
    'west',
    'door',
    'prompt.submit',
    expect.objectContaining({ session_id: 'cloud-runtime', text: 'Compare this' })
  ])
  expect(provision).not.toHaveBeenCalled()
})

it('routes a background comparison to Cloud and stops before prompt.submit on an older gateway', async () => {
  request.mockRejectedValue(new Error('invalid params for session.create: execution_target: unknown create field'))
  await expect(compare()).rejects.toThrow('execution_target')
  expect(getCloudTarget).toHaveBeenCalledExactlyOnceWith(cwd, 'dev', 'west')
  expect(provision).not.toHaveBeenCalled()
  expect(request).toHaveBeenCalledTimes(1)
  expect(request.mock.calls[0].slice(0, 4)).toEqual([
    'west',
    'door',
    'session.create',
    expect.objectContaining({ ...expected, model: 'other', provider: 'custom' })
  ])
})

it.each([
  ['send', send],
  ['tile', tile],
  ['compare', compare]
] as const)('does not fall back when the target disappears before %s', async (_name, create) => {
  getCloudTarget.mockResolvedValue(null)
  await expect(create()).rejects.toThrow(/cloud sandbox/i)
  expect(request).not.toHaveBeenCalled()
  expect(provision).not.toHaveBeenCalled()
})

it('requires another explicit pick if the mapping changed', async () => {
  getCloudTarget.mockResolvedValue({ ...target, repository: 'org/something-else' })
  await expect(send()).rejects.toThrow(/cloud sandbox/i)
  expect(provision).not.toHaveBeenCalled()
})

it('never probes Cloud for an ordinary send on a different owner or project', async () => {
  for (const other of [
    { ...route, targetProfile: 'ops' },
    { ...route, connectionId: 'east' }
  ]) {
    const { params } = await buildSendSessionCreate(cwd, other, 'door', false, 'other')
    expect(params).not.toHaveProperty('execution_target')
  }

  const { params } = await buildNewSessionTileCreate('/other', route, 'door', undefined, null, 'sessions')
  expect(params).not.toHaveProperty('execution_target')
  expect(getCloudTarget).not.toHaveBeenCalled()
  expect(provision).toHaveBeenCalledTimes(2)
})
