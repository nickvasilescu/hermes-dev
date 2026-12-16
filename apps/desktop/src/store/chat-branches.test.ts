import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { HermesGitWorktree } from '@/global'

const worktreeList = vi.fn<(repo: string) => Promise<HermesGitWorktree[]>>()
const removed: Record<string, string> = {}

vi.mock('@/lib/desktop-git', () => ({ desktopGit: () => ({ worktreeList }) }))
vi.mock('./chat-worktree-restore', () => ({ $removedWorktreeBranches: { get: () => removed } }))

const {
  $folderBranches,
  chatBranchOf,
  FOLDER_BRANCH_REFRESH_MS,
  folderBranchesFrom,
  folderBranchOf,
  refreshFolderBranches,
  repoOfFolder,
  resetFolderBranchesForTests
} = await import('./chat-branches')

const REPO = '/Users/me/code/acme-web'
const TREE = `${REPO}/.worktrees/hermes-ab12cd34`

const tree = (path: string, branch: null | string, over: Partial<HermesGitWorktree> = {}): HermesGitWorktree => ({
  branch,
  detached: false,
  isMain: false,
  locked: false,
  path,
  ...over
})

const LIST = [
  tree(REPO, 'feat/sidebar', { isMain: true }),
  tree(TREE, 'feat/login'),
  tree(`${REPO}/.worktrees/scratch`, null, { detached: true })
]

beforeEach(() => {
  resetFolderBranchesForTests()
  worktreeList.mockReset()
})

describe('folder branches', () => {
  it('does not use renamed, live or recorded host branches for a Cloud chat', () => {
    const cloud = { cloud_workspace: true, cwd: TREE, git_branch: 'recorded', git_repo_root: REPO }
    expect(chatBranchOf(cloud, 'renamed', folderBranchesFrom(LIST))).toEqual({ branch: null, root: null })
  })

  it('maps linked worktrees to their branch and main checkout, never the main checkout itself', () => {
    expect(folderBranchesFrom(LIST)).toEqual({ [TREE]: { branch: 'feat/login', root: REPO } })
  })

  it('finds the tree a chat folder is in, a subfolder included, but not a folder under the main checkout', () => {
    const byFolder = folderBranchesFrom(LIST)

    expect(folderBranchOf(`${TREE}/apps/web`, byFolder)?.branch).toBe('feat/login')
    expect(folderBranchOf(`${TREE}/`, byFolder)?.branch).toBe('feat/login')
    expect(folderBranchOf(`${REPO}/apps/web`, byFolder)).toBeUndefined()
    expect(folderBranchOf(`${REPO}/.worktrees/hermes-gone0000`, byFolder)).toBeUndefined()
  })

  it('prefers a renamed branch, then the live tree, then the row', () => {
    const byFolder = folderBranchesFrom(LIST)
    const row = { cwd: TREE, git_branch: null, git_repo_root: null }

    expect(chatBranchOf(row, undefined, byFolder)).toEqual({ branch: 'feat/login', root: REPO })
    expect(chatBranchOf(row, 'feat/renamed', byFolder).branch).toBe('feat/renamed')
    expect(chatBranchOf({ cwd: '/Users/me', git_branch: 'x', git_repo_root: '/r' }, undefined, byFolder)).toEqual({
      branch: 'x',
      root: '/r'
    })
  })

  it('asks each repo once per window, from the checkout a .worktrees folder sits under', async () => {
    worktreeList.mockResolvedValue(LIST)

    expect(repoOfFolder(`${TREE}/apps`)).toBe(REPO)

    await refreshFolderBranches([TREE, `${TREE}/apps`, REPO, null], 1_000)
    await refreshFolderBranches([TREE], 1_000 + FOLDER_BRANCH_REFRESH_MS - 1)

    expect(worktreeList).toHaveBeenCalledTimes(1)
    expect(worktreeList).toHaveBeenCalledWith(REPO)
    expect($folderBranches.get()[TREE]?.branch).toBe('feat/login')

    await refreshFolderBranches([TREE], 1_000 + FOLDER_BRANCH_REFRESH_MS)
    expect(worktreeList).toHaveBeenCalledTimes(2)
  })

  it('keeps a removed tree’s last branch, and a folder outside git has none', async () => {
    worktreeList.mockResolvedValueOnce(LIST)
    await refreshFolderBranches([TREE], 0)

    worktreeList.mockResolvedValueOnce([tree(REPO, 'feat/sidebar', { isMain: true })])
    worktreeList.mockRejectedValueOnce(new Error('not a git repository'))
    await refreshFolderBranches([TREE, '/Users/me'], FOLDER_BRANCH_REFRESH_MS)

    expect($folderBranches.get()[TREE]?.branch).toBe('feat/login')
    expect(Object.keys($folderBranches.get())).toEqual([TREE])
  })

  it('knows a tree the settled-chat cleanup removed before this window listed it, from the kept branch', async () => {
    const gone = `${REPO}/.worktrees/hermes-0c53b414`

    removed[gone] = 'hermes/question-inbox-tab'
    worktreeList.mockResolvedValueOnce([tree(REPO, 'feat/sidebar', { isMain: true })])
    await refreshFolderBranches([gone], 0)
    delete removed[gone]

    expect(folderBranchOf(gone, $folderBranches.get())).toEqual({ branch: 'hermes/question-inbox-tab', root: REPO })
  })
})
