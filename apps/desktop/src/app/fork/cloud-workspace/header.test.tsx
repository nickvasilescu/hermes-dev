import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { atom } from 'nanostores'
import { afterEach, expect, it, vi } from 'vitest'

import { HeaderShipControl } from '@/app/ship/ship-control'
import { RootTooltipProvider } from '@/components/ui/tooltip'

const { localWatcher, request } = vi.hoisted(() => ({ localWatcher: vi.fn(), request: vi.fn() }))
const focused = atom('one')
vi.mock('@/store/cloud-workspace', async () => {
  const { useStore } = await import('@nanostores/react')

  return {
    cloudRequest: request,
    useCloudSession: () => ({ backend: 'test', sessionId: useStore(focused) })
  }
})
vi.mock('@/app/ship/use-turn-end-panels', () => ({ useTurnEndPanels: localWatcher }))

const button = (name: string) => screen.getByRole('button', { name })

function mount() {
  render(
    <RootTooltipProvider>
      <HeaderShipControl compact />
    </RootTooltipProvider>
  )
  expect(localWatcher).not.toHaveBeenCalled()
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(button('Cloud workspace'))
}

afterEach(() => {
  cleanup()
  focused.set('one')
  request.mockReset()
  vi.unstubAllGlobals()
})

const review = { repository: 'org/repo', branch: 'topic', base: 'main', revision: 'r1', text: '+change' }

it('requires a fresh complete review, title and explicit confirmation before publishing', async () => {
  request
    .mockResolvedValueOnce({ status: 'running', branch: 'topic' })
    .mockResolvedValueOnce(review)
    .mockRejectedValueOnce(new Error('stale'))
    .mockResolvedValueOnce({ ...review, revision: 'r2' })
    .mockResolvedValueOnce({ url: 'https://github.com/org/repo/pull/3' })
  mount()
  expect(await screen.findByText('running')).toBeTruthy()
  expect(request.mock.calls).toEqual([['one', { action: 'status' }]])
  expect(screen.queryByRole('textbox', { name: 'PR title' })).toBeNull()

  async function confirm() {
    fireEvent.click(button('Review changes'))
    expect(await screen.findByText('+change')).toBeTruthy()
    expect(button('Ship').hasAttribute('disabled')).toBe(true)
    fireEvent.change(screen.getByRole('textbox', { name: 'PR title' }), { target: { value: 'New feature' } })
    fireEvent.click(button('Ship'))
    const dialog = screen.getByRole('dialog', { name: 'Commit, push & create PR' })
    expect(within(dialog).getByText(/non-ignored/)).toBeTruthy()
    expect(request).toHaveBeenLastCalledWith('one', { action: 'review' })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Commit, push & create PR' }))
  }

  await confirm()
  expect(await screen.findByText(/check base branch protection and review again/i)).toBeTruthy()
  expect(request).toHaveBeenLastCalledWith('one', { action: 'ship', title: 'New feature', revision: 'r1' })
  expect(screen.queryByRole('button', { name: 'Ship' })).toBeNull()
  await confirm()
  const link = await screen.findByRole('link', { name: 'Open PR' })
  expect(link.getAttribute('href')).toBe('https://github.com/org/repo/pull/3')
  expect(request).toHaveBeenLastCalledWith('one', { action: 'ship', title: 'New feature', revision: 'r2' })
  act(() => focused.set('two'))
  expect(screen.queryByRole('dialog')).toBeNull()
  expect(request).toHaveBeenCalledTimes(5)
})

it('opens only an explicitly requested HTTPS preview, once, and discards stale links and URL-bearing errors', async () => {
  const pending = Promise.withResolvers<{ url: string }>()
  const signed = 'https://preview.example/secret?token=sample'
  const openCloudPreview = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error(signed))
  const openExternal = vi.fn()
  vi.stubGlobal('hermesDesktop', { openCloudPreview, openExternal })
  request
    .mockResolvedValueOnce({ status: 'paused' })
    .mockResolvedValueOnce({ url: signed })
    .mockResolvedValueOnce({ url: 'http://preview.example/insecure' })
    .mockResolvedValueOnce({ url: signed })
    .mockReturnValueOnce(pending.promise)
  mount()
  await screen.findByText('paused')
  const field = screen.getByLabelText('Port')
  const open = button('Open preview')
  fireEvent.change(field, { target: { value: '65536' } })
  expect(open.hasAttribute('disabled')).toBe(true)
  fireEvent.change(field, { target: { value: '1023' } })
  expect(open.hasAttribute('disabled')).toBe(true)
  fireEvent.change(field, { target: { value: '1024' } })
  expect(open.hasAttribute('disabled')).toBe(false)
  expect(request).toHaveBeenCalledTimes(1)
  fireEvent.change(field, { target: { value: '5173' } })
  await act(async () => {
    fireEvent.click(open)
  })
  expect(request).toHaveBeenLastCalledWith('one', { action: 'preview', port: 5173 })
  expect(openCloudPreview.mock.calls).toEqual([[signed]])
  await act(async () => {
    fireEvent.click(open)
  })
  expect(openCloudPreview).toHaveBeenCalledTimes(1)
  expect(screen.getByText('Preview unavailable')).toBeTruthy()
  await act(async () => {
    fireEvent.click(open)
  })
  expect(screen.getByRole('dialog').innerHTML).not.toContain('token=sample')
  fireEvent.click(open)
  act(() => focused.set('two'))
  await act(async () => pending.resolve({ url: signed }))
  expect(openCloudPreview).toHaveBeenCalledTimes(2)
  expect(openExternal).not.toHaveBeenCalled()
})
