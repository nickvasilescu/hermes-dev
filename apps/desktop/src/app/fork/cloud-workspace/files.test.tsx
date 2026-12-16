import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { atom } from 'nanostores'
import { afterEach, expect, it, vi } from 'vitest'

import { FilesPane, ReviewPaneContent } from '@/app/contrib/panes'

const { request } = vi.hoisted(() => ({ request: vi.fn() }))
const focused = atom<null | string>('one')

vi.mock('@/store/cloud-workspace', async () => {
  const { useStore } = await import('@nanostores/react')

  return {
    cloudRequest: request,
    useCloudSession() {
      const sessionId = useStore(focused)

      return sessionId ? { backend: 'test', sessionId } : null
    }
  }
})
vi.mock('@/app/right-sidebar', () => ({ RightSidebarPane: () => <div>Local tree</div> }))
vi.mock('@/app/right-sidebar/review', () => ({ ReviewPane: () => <div>Local Git</div> }))

afterEach(() => {
  cleanup()
  focused.set('one')
  request.mockReset()
})

it('browses cloud paths on demand, never feeding file text into the local preview', async () => {
  const read = Promise.withResolvers<{ text: string }>()
  request
    .mockResolvedValueOnce({ entries: [{ name: 'src', path: 'src', directory: true }] })
    .mockResolvedValueOnce({ entries: [{ name: 'page.html', path: 'src/page.html', directory: false }] })
    .mockResolvedValueOnce({ text: '<img src="private">', truncated: true })
    .mockReturnValueOnce(read.promise)
  render(<FilesPane />)
  expect(screen.queryByText('Local tree')).toBeNull()
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Browse files' }))
  fireEvent.click(await screen.findByRole('button', { name: 'src' }))
  fireEvent.click(await screen.findByRole('button', { name: 'page.html' }))
  expect(await screen.findByText('<img src="private">')).toBeTruthy()
  expect(screen.queryByRole('img')).toBeNull()
  expect(screen.getByText(/truncated/i)).toBeTruthy()
  expect(request.mock.calls).toEqual([
    ['one', { action: 'list', path: '' }],
    ['one', { action: 'list', path: 'src' }],
    ['one', { action: 'read', path: 'src/page.html' }]
  ])
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  act(() => focused.set('two'))
  await act(async () => read.resolve({ text: 'late response' }))
  expect(screen.queryByText('late response')).toBeNull()
  expect(screen.getByRole('button', { name: 'Browse files' })).toBeTruthy()
  expect(request).toHaveBeenCalledTimes(4)
  act(() => focused.set(null))
  expect(screen.getByText('Local tree')).toBeTruthy()
})

it('shows the remote diff only on request and drops it as soon as the focused chat changes', async () => {
  request.mockResolvedValueOnce({
    repository: 'org/repo',
    branch: 'feature',
    text: 'diff --git a/test b/test\n+new file',
    truncated: true
  })
  render(<ReviewPaneContent />)
  expect(screen.queryByText('Local Git')).toBeNull()
  expect(request).not.toHaveBeenCalled()
  fireEvent.click(screen.getByRole('button', { name: 'Review changes' }))
  expect(await screen.findByText('+new file')).toBeTruthy()
  expect(screen.getByText(/truncated/i)).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Ship' })).toBeNull()
  expect(request.mock.calls).toEqual([['one', { action: 'review' }]])
  act(() => focused.set('two'))
  expect(screen.queryByText('+new file')).toBeNull()
  expect(request).toHaveBeenCalledTimes(1)
  act(() => focused.set(null))
  expect(screen.getByText('Local Git')).toBeTruthy()
})
