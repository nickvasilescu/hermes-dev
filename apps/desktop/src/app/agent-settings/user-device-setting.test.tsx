// @vitest-environment jsdom
import { userDeviceAgentKey } from '@hermes/shared'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { DesktopConnectionsRegistry } from '@/global'
import { $connectionsRegistry } from '@/store/connection-registry-state'
import { $fleetRoster } from '@/store/fleet-roster'
import { $userDevice } from '@/store/user-device'

import { AgentUserDeviceSetting } from './user-device-setting'

vi.mock('@/store/shell-variant', async importOriginal => ({
  ...(await importOriginal<object>()),
  usePortalShell: () => true
}))

const descriptor = {
  arch: 'x64',
  cwd: '/home/me',
  device_id: 'dev-1',
  home: '/home/me',
  hostname: 'pc',
  os: 'linux' as const,
  os_version: 'Linux',
  shell: '/bin/bash',
  shell_available: true,
  temp_dir: '/tmp',
  username: 'me'
}

// A managed SSH connection pinned to the box's `default` profile: the Desktop's `mara` is served as
// `default` there, and the box's requests and `off_profiles` name `default`. No roster row names `mara`.
const registry = {
  connections: [{ host: 'box.lan', id: 'box', kind: 'ssh', label: 'Box', remoteProfile: 'default' }],
  primary: 'local',
  version: 1
} as unknown as DesktopConnectionsRegistry

const owner = { connectionId: 'box', profile: 'mara' }

describe('Remote execution for an SSH alias', () => {
  const setMode = vi.fn(async (agent: unknown, mode: string) => ({
    agents: { [userDeviceAgentKey(agent as typeof owner)]: mode },
    descriptor
  }))

  beforeEach(() => {
    // Radix Select scrolls its options into view; jsdom has no layout.
    HTMLElement.prototype.scrollIntoView ??= () => undefined
    setMode.mockClear()
    $fleetRoster.set({ agents: [], sources: [] } as never)
    $userDevice.set({ agents: {}, descriptor })
    ;(window as unknown as { hermesDesktop: unknown }).hermesDesktop = {
      userDevice: { onChanged: () => () => undefined, setMode, state: async () => $userDevice.get() }
    }
  })

  afterEach(() => {
    cleanup()
    $connectionsRegistry.set(null)
    $fleetRoster.set(null)
    $userDevice.set(null)
    delete (window as unknown as { hermesDesktop?: unknown }).hermesDesktop
  })

  it('pairs only a matching owner DM, shows no connection until confirmed, and revokes offline', async () => {
    const agent = { connectionId: 'box', profile: 'default' }
    const sender = '+12025550123'
    const dm = `any;-;${sender}`
    const mac = { ...descriptor, os: 'macos' as const }
    const setPairing = vi.fn(async (_, value) => ({
      agents: {},
      descriptor: mac,
      pairings: value ? { [userDeviceAgentKey(agent)]: { ...value, enabled: true, revision: 1 } } : {}
    }))
    Object.assign(window.hermesDesktop!.userDevice!, { setPairing })
    $userDevice.set({ agents: {}, descriptor: mac })
    $connectionsRegistry.set(registry)
    await act(async () => {
      render(<AgentUserDeviceSetting owner={owner} />)
    })
    const pair = screen.getByRole('button', { name: 'Pair this Mac' })
    const number = screen.getByLabelText('Verified Photon number')
    const thread = screen.getByLabelText('iMessage DM ID')
    const change = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } })
    change(number, '2025550123')
    change(thread, '2025550123')
    expect(pair).toHaveProperty('disabled', true)
    change(number, sender)
    change(thread, 'any;-;+12025550124')
    expect(pair).toHaveProperty('disabled', true)
    change(thread, sender)
    expect(pair).toHaveProperty('disabled', false)
    change(thread, dm)
    await act(async () => {
      fireEvent.click(pair)
    })
    expect(setPairing).toHaveBeenCalledWith(agent, { sender, dm })
    expect(screen.getByText('Offline')).toBeTruthy()
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Revoke' }))
    })
    expect(setPairing).toHaveBeenLastCalledWith(agent, null)
    expect(screen.getByLabelText('Verified Photon number')).toHaveProperty('value', '')
  })

  it("saves Off under the profile the connection's route serves, not the Desktop name", async () => {
    $connectionsRegistry.set(registry)

    await act(async () => {
      render(<AgentUserDeviceSetting owner={owner} />)
    })
    await act(async () => {
      fireEvent.click(screen.getByRole('combobox', { name: 'Remote execution' }))
    })
    await act(async () => {
      fireEvent.click(await screen.findByRole('option', { name: 'Off' }))
    })

    expect(setMode).toHaveBeenCalledWith({ connectionId: 'box', profile: 'default' }, 'off')
  })

  it('saves nothing while the connection is not known yet', async () => {
    await act(async () => {
      render(<AgentUserDeviceSetting owner={owner} />)
    })

    expect(screen.getByRole('combobox', { name: 'Remote execution' })).toHaveProperty('disabled', true)
  })
})
