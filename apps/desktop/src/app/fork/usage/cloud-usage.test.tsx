import { render, screen } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { cloudUsage } from '@/store/cloud-workspace'

import { CloudUsage } from './cloud-usage'

vi.mock('@/store/cloud-workspace', () => ({ cloudUsage: vi.fn() }))
vi.mock('@/store/connections', async () => ({ $activeConnectionId: (await import('nanostores')).atom('local') }))
vi.mock('@/store/profile', async () => ({ $activeGatewayProfile: (await import('nanostores')).atom('team') }))

it('labels reservations as estimates for the active owner, not invoices', async () => {
  vi.mocked(cloudUsage).mockResolvedValue({
    providers: [{ backend: 'cloud', label: 'Test cloud', daily_minutes: 120, minutes: 30, estimated_usd: 0.23 }]
  })
  render(<CloudUsage />)
  expect(await screen.findByText('Test cloud')).toBeTruthy()
  expect(screen.getByText(/30 of 120 min/)).toBeTruthy()
  expect(screen.getByText(/\$0.23/)).toBeTruthy()
  expect(screen.getByText(/not a bill/i)).toBeTruthy()
  expect(cloudUsage).toHaveBeenCalledWith('team', 'local')
})
