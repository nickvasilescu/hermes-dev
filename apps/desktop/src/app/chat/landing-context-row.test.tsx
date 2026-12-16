// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { newChatSendOwner } from '@/app/session/hooks/use-session-actions/new-chat-send-target'
import { buildSendSessionCreate } from '@/app/session/hooks/use-session-actions/pending-project-create'
import { TooltipProvider } from '@/components/ui/tooltip'
import { $repoStatusByCwd } from '@/store/coding-status'
import { $newChatCloudPicks } from '@/store/new-chat-worktree-cloud'
import { $newChatConnectionId, $newChatProfile, $newChatRoute } from '@/store/profile'
import { deferred } from '@/test/deferred'

import { LandingContextRow } from './landing-context-row'

const request = vi.hoisted(() => vi.fn())
vi.mock('@/store/gateway', async original => ({
  ...(await original<object>()),
  requestGatewayForAgent: request
}))
vi.mock('@/store/profile', async original => ({
  ...(await original<object>()),
  ensureGatewayAgent: vi.fn()
}))
vi.mock('@/store/coding-status', async original => ({
  ...(await original<object>()),
  registerRepoStatusCwd: () => undefined
}))

const cwd = '/work/acme'
const route = { connectionId: 'west', profile: 'door', targetProfile: 'dev' }
const target = { backend: 'test-sandbox', base: 'origin/release', label: 'Cloud VM', repository: 'org/acme' }

function row(folder = cwd) {
  return (
    <TooltipProvider>
      <LandingContextRow cwd={folder} profile="dev" />
    </TooltipProvider>
  )
}

function openMenu(name: string) {
  fireEvent.pointerDown(screen.getByRole('button', { name }), { button: 0, ctrlKey: false, pointerType: 'mouse' })
}

beforeEach(() => {
  request.mockReset()
  $newChatRoute.set(route)
  const repo = {
    added: 0,
    ahead: 0,
    behind: 0,
    branch: 'feature',
    changed: 0,
    conflicted: 0,
    defaultBranch: 'main',
    detached: false,
    files: [],
    removed: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0
  }
  $repoStatusByCwd.set({ [cwd]: repo, '/work/other': repo })
})

afterEach(() => {
  cleanup()
  $newChatCloudPicks.set({})
  $newChatConnectionId.set(null)
  $newChatProfile.set(null)
  $newChatRoute.set(null)
  $repoStatusByCwd.set({})
})

it('only offers a cloud target on open and replaces the local branch switcher for that folder and owner', async () => {
  request.mockResolvedValue({ targets: [target] })
  const view = render(row())
  expect(request).not.toHaveBeenCalled()
  expect(screen.getByRole('button', { name: 'feature' })).toBeTruthy()

  openMenu('Local')
  const option = await screen.findByRole('menuitem', { name: /Cloud sandbox.*origin\/release/ })
  expect(request).toHaveBeenCalledExactlyOnceWith('west', 'dev', 'workspace.targets', { cwd, profile: 'dev' })
  fireEvent.click(option)
  expect(screen.getByRole('button', { name: 'Cloud sandbox' })).toBeTruthy()
  expect(screen.getByText('From origin/release')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'feature' })).toBeNull()

  view.rerender(row('/work/other'))
  expect(screen.getByRole('button', { name: 'Local' })).toBeTruthy()
  view.rerender(row())
  act(() => $newChatRoute.set({ ...route, connectionId: 'east' }))
  expect(screen.getByRole('button', { name: 'Local' })).toBeTruthy()
  act(() => $newChatRoute.set({ ...route, targetProfile: 'other' }))
  expect(screen.getByRole('button', { name: 'Local' })).toBeTruthy()
  act(() => $newChatRoute.set(route))
  openMenu('Cloud sandbox')
  fireEvent.click(screen.getByRole('menuitem', { name: /Local/ }))
  expect(screen.getByRole('button', { name: 'feature' })).toBeTruthy()
})

it('keeps Cloud disabled while checking an owner again after switching back in the same menu', async () => {
  const east = deferred<{ targets: (typeof target)[] }>()
  const west = deferred<{ targets: (typeof target)[] }>()
  request
    .mockResolvedValueOnce({ targets: [target] })
    .mockReturnValueOnce(east.promise)
    .mockReturnValueOnce(west.promise)
  render(row())
  openMenu('Local')
  await screen.findByRole('menuitem', { name: /Cloud sandbox.*origin\/release/ })
  act(() => $newChatRoute.set({ ...route, connectionId: 'east' }))
  act(() => $newChatRoute.set(route))
  await act(async () => east.resolve({ targets: [target] }))
  expect(screen.getByRole('menuitem', { name: /Cloud sandbox/ }).getAttribute('aria-disabled')).toBe('true')
  await act(async () => west.resolve({ targets: [] }))
  expect(screen.getByRole('menuitem', { name: /Cloud sandbox.*unavailable/i })).toBeTruthy()
})

it('rechecks the profile rail’s captured source on send and never turns a probe failure into Local', async () => {
  $newChatRoute.set(null)
  $newChatProfile.set('dev')
  $newChatConnectionId.set('east')
  request.mockResolvedValueOnce({ targets: [target] }).mockRejectedValueOnce(new Error('Gateway disconnected'))
  render(row())
  openMenu('Local')
  fireEvent.click(await screen.findByRole('menuitem', { name: /Cloud sandbox.*origin\/release/ }))

  const owner = newChatSendOwner()
  await expect(buildSendSessionCreate(cwd, owner.route, owner.profile, false, 'send')).rejects.toThrow(
    /cloud sandbox is unavailable/i
  )
  const lookup = ['east', 'dev', 'workspace.targets', { cwd, profile: 'dev' }]
  expect(request.mock.calls).toEqual([lookup, lookup])
  expect(screen.getByRole('button', { name: 'Cloud sandbox' })).toBeTruthy()
})

it('explains a missing target without allowing Cloud to be selected', async () => {
  request.mockResolvedValue({ targets: [] })
  render(row())
  openMenu('Local')
  const option = await screen.findByRole('menuitem', { name: /Cloud sandbox.*unavailable/i })
  expect(option.getAttribute('aria-disabled')).toBe('true')
})
