import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { claimCloudTerminal } from '@/app/fork/cloud-workspace/terminal-scope'
import { ConfirmHost } from '@/components/confirm-host'
import { $confirmRequest } from '@/store/confirm'
import type { OAuthProvider } from '@/types/hermes'

import { ProvidersSettings } from './providers-settings'

const listOAuthProviders = vi.fn()
const disconnectOAuthProvider = vi.fn()
const startManualProviderOAuth = vi.fn()
const runInTerminal = vi.fn()
const notify = vi.fn()
const notifyError = vi.fn()

vi.mock('@/hermes', () => ({
  setApiRequestProfile: vi.fn(),
  getProfiles: async () => ({ profiles: [] }),
  disconnectOAuthProvider: (...args: unknown[]) => disconnectOAuthProvider(...args),
  getEnvVars: async () => ({}),
  listOAuthProviders: (...args: unknown[]) => listOAuthProviders(...args)
}))

vi.mock('@/store/onboarding', () => ({
  $desktopOnboarding: atom({ manual: false }),
  startManualProviderOAuth: (...args: unknown[]) => startManualProviderOAuth(...args),
  startManualLocalEndpoint: vi.fn()
}))

vi.mock('@/app/right-sidebar/terminal/run-in-terminal', () => ({
  runInTerminal: (...args: unknown[]) => runInTerminal(...args),
  terminalReaches: () => true
}))

vi.mock('@/store/notifications', () => ({
  notify: (notification: unknown) => notify(notification),
  notifyError: (...args: unknown[]) => notifyError(...args)
}))

const COMMAND = 'Remove-Item -LiteralPath "$HOME/.external/credentials.json" -Force -ErrorAction Stop'

function connectedExternal(patch: Partial<OAuthProvider> = {}): OAuthProvider {
  return {
    cli_command: 'external login',
    disconnect_command: COMMAND,
    disconnectable: false,
    docs_url: '',
    flow: 'external',
    id: 'external-cli',
    name: 'External CLI',
    status: { logged_in: true },
    ...patch
  }
}

beforeEach(() => {
  runInTerminal.mockReturnValue(true)
  listOAuthProviders.mockResolvedValue({ providers: [connectedExternal()] })
  disconnectOAuthProvider.mockResolvedValue({ ok: false, provider: 'nous' })
  Object.defineProperty(window, 'hermesDesktop', {
    configurable: true,
    value: { terminal: {} }
  })
})

afterEach(() => {
  cleanup()
  $confirmRequest.set(null)
  vi.clearAllMocks()
})

async function renderAccounts() {
  await act(async () => {
    render(
      <>
        <ProvidersSettings onClose={vi.fn()} onViewChange={vi.fn()} view="accounts" />
        <ConfirmHost />
      </>
    )
  })
}

describe('connected external provider row', () => {
  it('runs the terminal control as disconnect instead of starting sign-in', async () => {
    await renderAccounts()

    fireEvent.click(await screen.findByRole('button', { name: /Disconnect External CLI in terminal/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))

    await waitFor(() => expect(runInTerminal).toHaveBeenCalledWith(COMMAND, 'local', 'default'))
    expect(startManualProviderOAuth).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'success' }))
    expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Account removed' }))
  })

  it('shows how to disconnect instead of offering a hidden shell when Cloud owns the terminal', async () => {
    await renderAccounts()
    const disconnect = { name: /Disconnect External CLI in terminal/ }
    expect(await screen.findByRole('button', disconnect)).toBeTruthy()
    let release = () => {}
    act(() => {
      release = claimCloudTerminal('cloud')
    })
    try {
      expect(screen.queryByRole('button', disconnect)).toBeNull()
      expect(screen.getByText(/Local chat/)).toBeTruthy()
      expect(runInTerminal).not.toHaveBeenCalled()
    } finally {
      act(() => release())
    }
    expect(screen.getByRole('button', disconnect)).toBeTruthy()
  })

  it('explains a blocked disconnect if the terminal becomes unavailable during confirmation', async () => {
    await renderAccounts()
    fireEvent.click(await screen.findByRole('button', { name: /Disconnect External CLI in terminal/ }))
    runInTerminal.mockReturnValue(false)
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))

    await waitFor(() => expect(runInTerminal).toHaveBeenCalledWith(COMMAND, 'local', 'default'))
    expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'info' }))
    expect(notifyError).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringMatching(/terminal/i) }),
      expect.any(String)
    )
  })

  it('does not toast success when an API clear reports nothing was removed', async () => {
    listOAuthProviders.mockResolvedValue({
      providers: [
        {
          cli_command: 'hermes auth add nous',
          disconnectable: true,
          docs_url: '',
          flow: 'device_code',
          id: 'nous',
          name: 'Nous Portal',
          status: { logged_in: true }
        }
      ]
    })

    await renderAccounts()
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Nous Portal' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Disconnect' }))

    await waitFor(() => expect(disconnectOAuthProvider).toHaveBeenCalled())
    expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'success' }))
    expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ title: 'Account removed' }))
    expect(notifyError).toHaveBeenCalled()
  })
})
