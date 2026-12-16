import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { RootTooltipProvider } from '@/components/ui/tooltip'
import { cloudRequest } from '@/store/cloud-workspace'

import { CloudCleanup } from './cleanup'

vi.mock('@/store/cloud-workspace', () => ({ cloudRequest: vi.fn() }))

afterEach(() => {
  cleanup()
  vi.mocked(cloudRequest).mockReset()
})

it('does not offer deletion if the provider cannot verify the paused disk', async () => {
  vi.mocked(cloudRequest).mockResolvedValueOnce({ status: 'retirement_unavailable' })
  render(
    <RootTooltipProvider>
      <CloudCleanup onRetired={vi.fn()} sessionId="chat" />
    </RootTooltipProvider>
  )
  await act(async () => fireEvent.click(screen.getByText('Check merged work')))
  expect(screen.getByText(/cannot verify the paused disk/i)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Delete sandbox' })).toBeNull()
  expect(vi.mocked(cloudRequest)).toHaveBeenCalledExactlyOnceWith('chat', { action: 'check_cleanup' })
})

it('requires the merged revision and explicit confirmation for this exact disk', async () => {
  const request = vi.mocked(cloudRequest)
  const refresh = vi.fn()
  const proof = { status: 'recoverable', sandbox_id: 'disk', revision: 'a'.repeat(40), branch: 'hermes/example' }
  request.mockResolvedValueOnce(proof).mockResolvedValueOnce({ status: 'retired' })
  render(
    <RootTooltipProvider>
      <CloudCleanup onRetired={refresh} sessionId="chat" />
    </RootTooltipProvider>
  )
  expect(request).not.toHaveBeenCalled()
  await act(async () => fireEvent.click(screen.getByText('Check merged work')))
  expect(request).toHaveBeenCalledExactlyOnceWith('chat', { action: 'check_cleanup' })
  expect(screen.getByText(/ignored files/i)).toBeTruthy()
  await act(async () => fireEvent.click(screen.getByRole('button', { name: 'Delete sandbox' })))
  expect(request).toHaveBeenLastCalledWith('chat', { action: 'retire', sandbox_id: 'disk', revision: proof.revision })
  expect(refresh).toHaveBeenCalledTimes(1)
})
