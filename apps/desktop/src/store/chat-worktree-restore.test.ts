// @vitest-environment jsdom
import { atom } from 'nanostores'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/types/hermes'

const worktreeRestore = vi.fn()
const notify = vi.fn()
const notifyError = vi.fn()
let bridge: Record<string, unknown> | undefined = { worktreeRestore }

vi.mock('@/lib/desktop-git', () => ({ desktopGit: () => bridge }))
vi.mock('@/api/client', () => ({ getApiRequestConnection: () => null }))
vi.mock('./notifications', () => ({
  notify: (input: unknown) => notify(input),
  notifyError: (...args: unknown[]) => notifyError(...args)
}))
vi.mock('./session', () => ({ $sessions: atom<Partial<SessionInfo>[]>([]) }))
vi.mock('./worktree-branch-names', () => ({ $renamedBranches: atom<Record<string, string>>({}) }))

const { $removedWorktreeBranches, recordRemovedWorktree, restoreChatWorktree, restoreSessionWorktree } =
  await import('./chat-worktree-restore')
const { $sessions } = await import('./session')
const { $renamedBranches } = await import('./worktree-branch-names')

const REPO = '/Users/me/code/acme-web'
const TREE = `${REPO}/.worktrees/hermes-ab12cd34`
const row = (patch: Partial<SessionInfo> = {}) => ({
  connection_id: undefined,
  cwd: TREE,
  git_branch: 'hermes/ab12cd34',
  id: 'a',
  profile: 'omar',
  ...patch
})

describe('chat worktree restore', () => {
  beforeEach(() => {
    bridge = { worktreeRestore }
    worktreeRestore.mockReset().mockResolvedValue({ branch: 'hermes/fix-login', path: TREE, restored: true })
    notify.mockReset()
    notifyError.mockReset()
    $removedWorktreeBranches.set({})
    $renamedBranches.set({})
    $sessions.set([])
  })

  it('puts the kept branch back at the same path, locked for the chat profile, once', async () => {
    recordRemovedWorktree(TREE, 'hermes/fix-login')

    const [first, second] = await Promise.all([restoreChatWorktree(row()), restoreChatWorktree(row())])

    expect([first, second]).toEqual(['restored', 'restored'])
    expect(worktreeRestore).toHaveBeenCalledTimes(1)
    expect(worktreeRestore).toHaveBeenCalledWith(REPO, TREE, 'hermes/fix-login', { profile: 'omar' })
    expect(notify.mock.calls[0][0]).toMatchObject({ title: 'Worktree recreated' })
    expect($removedWorktreeBranches.get()).toEqual({})
  })

  it('falls back to the renamed branch, then the branch the chat started on', async () => {
    $renamedBranches.set({ [TREE]: 'hermes/fix-login' })
    await restoreChatWorktree(row())
    expect(worktreeRestore.mock.calls[0][2]).toBe('hermes/fix-login')

    $renamedBranches.set({})
    await restoreChatWorktree(row())
    expect(worktreeRestore.mock.calls[1][2]).toBe('hermes/ab12cd34')
  })

  it('is quiet when the tree is still there or its branch is gone', async () => {
    worktreeRestore.mockResolvedValueOnce({ branch: 'hermes/ab12cd34', path: TREE, restored: false })
    await expect(restoreChatWorktree(row())).resolves.toBe('present')

    worktreeRestore.mockResolvedValueOnce({ branch: null, path: TREE, restored: false })
    await expect(restoreChatWorktree(row())).resolves.toBe('no-branch')
    expect(notify).not.toHaveBeenCalled()
  })

  it('toasts git refusing, and the turn still goes ahead', async () => {
    worktreeRestore.mockRejectedValueOnce(new Error("'hermes/ab12cd34' is already checked out"))

    await expect(restoreChatWorktree(row())).resolves.toBe('failed')
    expect(notifyError).toHaveBeenCalledTimes(1)
  })

  it('costs nothing for other chats, remote chats, or a backend without the bridge', async () => {
    await expect(restoreChatWorktree(row({ cwd: REPO }))).resolves.toBe('skipped')
    await expect(restoreChatWorktree(row({ connection_id: 'vps' }))).resolves.toBe('skipped')
    await expect(restoreChatWorktree(row({ cloud_workspace: true }))).resolves.toBe('skipped')
    await expect(restoreChatWorktree(null)).resolves.toBe('skipped')

    bridge = {}
    await expect(restoreChatWorktree(row())).resolves.toBe('skipped')
    expect(worktreeRestore).not.toHaveBeenCalled()
  })

  it('finds the chat by stored id for the send path', async () => {
    $sessions.set([row({ _lineage_ids: ['root', 'a'], id: 'tip' }) as SessionInfo])

    await expect(restoreSessionWorktree('a')).resolves.toBe('restored')
    await expect(restoreSessionWorktree(null)).resolves.toBe('skipped')
    // Resume: the listed row stands in when the stored row could not be read.
    await expect(restoreChatWorktree(undefined, row())).resolves.toBe('restored')
  })
})
