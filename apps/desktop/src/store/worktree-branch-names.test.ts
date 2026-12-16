// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/types/hermes'

const branchRename = vi.fn()
let current: Record<string, string> = {}

vi.mock('@/lib/desktop-git', () => ({
  desktopGit: () => ({
    branchRename: (...args: string[]) => branchRename(...args),
    repoStatus: async (tree: string) => ({ branch: current[tree] })
  })
}))
vi.mock('./coding-status', () => ({ refreshRepoStatus: async () => undefined }))
vi.mock('./new-chat-worktree', () => ({ folderKey: (path: string) => path.trim().replace(/[\\/]+$/, '') }))

const { $sessions } = await import('./session')
const { $renamedBranches, branchNameFromTitle, renameWorktreeBranchOnTitle, rowBranch } =
  await import('./worktree-branch-names')

const tree = '/repo/.worktrees/hermes-ab12cd34'
const row = (title: null | string, title_source: SessionInfo['title_source'] = 'llm') =>
  ({ cwd: tree, id: 's1', title, title_source }) as SessionInfo
const settle = () => new Promise(resolve => setTimeout(resolve, 0))

describe('worktree branch names (after T3)', () => {
  beforeEach(() => {
    branchRename.mockReset()
    current = { [tree]: 'hermes/ab12cd34' }
    $sessions.set([])
    $renamedBranches.set({})
    localStorage.clear()
  })

  it('turns a title into hermes/<words>, cut at a word boundary', () => {
    expect(branchNameFromTitle('Fix the login redirect!')).toBe('hermes/fix-the-login-redirect')
    expect(branchNameFromTitle('Show working directory and current branch')).toBe(
      'hermes/show-working-directory-and-current'
    )
    expect(branchNameFromTitle('Café résumé')).toBe('hermes/cafe-resume')
    expect(branchNameFromTitle('…')).toBe('')
  })

  it('renames the temp branch once the chat has a title, and the card shows the new name', async () => {
    branchRename.mockResolvedValue({ branch: 'hermes/fix-login' })
    renameWorktreeBranchOnTitle(tree, '/repo', 'hermes/ab12cd34')

    $sessions.set([{ ...row('Cloud title'), cloud_workspace: true }])
    await settle()
    expect(rowBranch({ cloud_workspace: true, cwd: tree }, { [tree]: 'host' })).toBe('')
    $sessions.set([row(null)])
    $sessions.set([row('reply with just ok, this is about the login', 'derived')])
    await settle()
    expect(branchRename).not.toHaveBeenCalled()

    $sessions.set([row('Fix login')])
    await settle()
    await settle()

    expect(branchRename).toHaveBeenCalledWith(tree, 'hermes/ab12cd34', 'hermes/fix-login')
    expect(rowBranch({ cwd: tree, git_branch: 'hermes/ab12cd34' }, $renamedBranches.get())).toBe('hermes/fix-login')
  })

  it('leaves a branch the user already switched away from, or a non-temp branch, alone', async () => {
    current[tree] = 'feature/mine'
    renameWorktreeBranchOnTitle(tree, '/repo', 'hermes/ab12cd34')
    renameWorktreeBranchOnTitle('/repo/.worktrees/named', '/repo', 'feature/named')
    $sessions.set([row('Fix login'), { cwd: '/repo/.worktrees/named', id: 's2', title: 'Other' } as SessionInfo])
    await settle()
    await settle()

    expect(branchRename).not.toHaveBeenCalled()
  })
})
