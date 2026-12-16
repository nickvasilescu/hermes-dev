// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { setSelectedStoredSessionId } from '@/store/session'
import { makeSessionInfo } from '@/test/session-info'

import { useSettledWorktreeCleanup } from './use-settled-worktree-cleanup'

const sweepSettledWorktrees = vi.fn()

vi.mock('@/store/settled-worktree-cleanup', () => ({
  sweepSettledWorktrees: (...args: unknown[]) => sweepSettledWorktrees(...args)
}))

const TREE = '/Users/me/code/acme-web/.worktrees/hermes-ab12cd34'

describe('useSettledWorktreeCleanup', () => {
  beforeEach(() => {
    sweepSettledWorktrees.mockReset()
    setSelectedStoredSessionId(null)
  })

  it('sweeps settled worktree chats, and again when the open chat changes', async () => {
    const settled = [makeSessionInfo({ cwd: TREE, id: 'a' })]
    const all = [...settled, makeSessionInfo({ cwd: '/Users/me/code/acme-web', id: 'b' })]

    renderHook(() => useSettledWorktreeCleanup(settled, all))
    await waitFor(() => expect(sweepSettledWorktrees).toHaveBeenCalledWith(settled, all))

    const calls = sweepSettledWorktrees.mock.calls.length
    act(() => setSelectedStoredSessionId('b'))
    await waitFor(() => expect(sweepSettledWorktrees.mock.calls.length).toBeGreaterThan(calls))
  })

  it('does nothing while no settled chat is in a Hermes worktree', async () => {
    const settled = [makeSessionInfo({ cwd: '/Users/me/code/acme-web', id: 'a' })]

    renderHook(() => useSettledWorktreeCleanup(settled, settled))
    await new Promise(resolve => setTimeout(resolve, 20))

    expect(sweepSettledWorktrees).not.toHaveBeenCalled()
  })
})
