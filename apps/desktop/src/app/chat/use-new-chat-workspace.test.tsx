// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type * as Hermes from '@/hermes'
import { $repoWorktreesByCwd } from '@/store/coding-status'
import { $workspaceModeByFolder } from '@/store/new-chat-worktree'
import { $worktreeDefaults } from '@/store/worktree-default'

type HermesModule = typeof Hermes

const saveHermesConfig = vi.fn()

vi.mock('@/hermes', async importOriginal => ({
  ...(await importOriginal<HermesModule>()),
  getHermesConfigRecord: async () => ({ worktree: false }),
  saveHermesConfig: (...args: unknown[]) => saveHermesConfig(...args)
}))

const { useNewChatWorkspace } = await import('./use-new-chat-workspace')

const repo = '/Users/me/code/acme-web'
const tree = (path: string, isMain: boolean) => ({ branch: null, detached: false, isMain, locked: false, path })

describe('useNewChatWorkspace', () => {
  beforeEach(() => {
    $worktreeDefaults.set({})
    $workspaceModeByFolder.set({})
    $repoWorktreesByCwd.set({ [repo]: [tree(repo, true)] })
    saveHermesConfig.mockReset()
  })

  it('shows the mode the send will use, the moment the default is switched', async () => {
    saveHermesConfig.mockResolvedValue({ ok: true })
    const { result } = renderHook(() => useNewChatWorkspace(repo, 'default'))

    expect(result.current.mode).toBe('local')

    await act(async () => result.current.setAlwaysWorktree(true))
    expect(result.current).toMatchObject({ alwaysWorktree: true, mode: 'worktree' })
    expect(saveHermesConfig).toHaveBeenCalledWith({ worktree: true }, 'default')

    // Picking Local here sticks for this folder only; the default stays on.
    act(() => result.current.setMode('local'))
    expect(result.current).toMatchObject({ alwaysWorktree: true, mode: 'local' })
    expect($workspaceModeByFolder.get()).toEqual({ [repo]: 'local' })
  })
})
