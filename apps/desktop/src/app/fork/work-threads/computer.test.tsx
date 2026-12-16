// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import type * as Gateway from '@/store/gateway'

import { Computer } from './computer'

const request = vi.hoisted(() => vi.fn())
const dispose = vi.hoisted(() => vi.fn())
vi.mock('@/store/gateway', async original => ({
  ...(await original<typeof Gateway>()),
  requestGatewayForAgent: request
}))
vi.mock('@/plugins/orgo-computer/relay-screen', () => ({
  RelayScreen: class {
    constructor(_canvas: unknown, _conn: unknown, update: (s: unknown) => void, options: { watch: boolean }) {
      update({ kind: 'live', control: !options.watch })
    }
    dispose = dispose
  }
}))
afterEach(() => {
  vi.unstubAllGlobals()
  cleanup()
  request.mockReset()
  dispose.mockReset()
})
const owner = { connectionId: 'ssh', profile: 'bot', id: 'chat' }
const card = { id: 'one', instruction: 'Choose a layout.', computer: 'isolated', status: 'pending', mine: false }
it('watches once, expands without reconnecting, hands back and collapses', async () => {
  vi.stubGlobal('IntersectionObserver', undefined)
  request.mockImplementation(async (_c, _p, _m, { action }) => {
    if (action === 'view') {
      return { card }
    }
    if (action === 'done') {
      return { card: { ...card, status: 'done' } }
    }
    return {
      card: action === 'take' ? { ...card, status: 'controlling', mine: true } : card,
      stream: { grant: 'fixture', streamUrl: 'https://example.invalid' }
    }
  })
  render(<Computer owner={owner} />)
  const take = await screen.findByRole('button', { name: 'Take over' })
  await waitFor(() => expect(take.hasAttribute('disabled')).toBe(false))
  fireEvent.click(screen.getByLabelText('Expand computer'))
  expect(request.mock.calls.map(c => c[3].action)).toEqual(['view', 'watch'])
  fireEvent.click(take)
  const done = await screen.findByRole('button', { name: "I'm done" })
  await waitFor(() => expect(done.hasAttribute('disabled')).toBe(false))
  fireEvent.click(done)
  await screen.findByText('Control returned')
  expect(screen.queryByText('Needs you')).toBeNull()
  expect(request.mock.calls.map(c => c[3].action)).toEqual(['view', 'watch', 'take', 'done'])
  expect(dispose).toHaveBeenCalledTimes(2)
})
it('never attempts a stream on a blocked private request', async () => {
  request.mockResolvedValue({ card: { ...card, computer: '', status: 'unsupported' } })
  render(<Computer owner={owner} />)
  await screen.findByText(/Isolation required/)
  expect(request).toHaveBeenCalledTimes(1)
  expect(screen.queryByText('Take over')).toBeNull()
  expect(screen.queryByText('Needs you')).toBeNull()
})
