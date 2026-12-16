// @vitest-environment jsdom
import { atom } from 'nanostores'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { HermesGitWorktree } from '@/global'

const startWorkInRepo = vi.fn()

vi.mock('./projects', () => ({ startWorkInRepo: (...args: unknown[]) => startWorkInRepo(...args) }))
vi.mock('./coding-status', () => ({
  repoStatusForCwd: (cwd: string) =>
    atom(
      cwd === '/repo'
        ? { branch: 'main' }
        : cwd === '/stacked'
          ? { branch: 'feat/old-work', defaultBranch: 'main' }
          : null
    )
}))
vi.mock('@/api/client', () => ({ getApiRequestConnection: () => null }))

// The profile's `worktree` config key, and the git the send asks whether the folder is a repo.
let alwaysWorktree = false
let repos: Record<string, HermesGitWorktree[]> = {}

const tree = (path: string, isMain = false): HermesGitWorktree => ({
  branch: null,
  detached: false,
  isMain,
  locked: false,
  path
})

vi.mock('./worktree-default', () => ({
  worktreeDefaultFor: async () => alwaysWorktree,
  worktreeDefaultScope: (_route: unknown, profile: string) => ({ connectionId: '', profile })
}))

const fakeGit = {
  repoStatus: async (path: string) => (path in repos ? { branch: 'main' } : null),
  worktreeList: async (path: string) => repos[path] ?? []
}

vi.mock('@/lib/desktop-git', () => ({ desktopGit: () => fakeGit, desktopGitFor: () => fakeGit }))

const renameWorktreeBranchOnTitle = vi.fn()

vi.mock('./worktree-branch-names', () => ({ renameWorktreeBranchOnTitle }))
vi.mock('./session', () => ({ $sessions: atom([]) }))

const approvedSetupScript = vi.fn(async (): Promise<string | undefined> => undefined)
const reportSetup = vi.fn()

vi.mock('./worktree-setup', () => ({ approvedSetupScript, reportSetup }))

const {
  $workspaceModeByFolder,
  defaultModeForFolder,
  defaultWorktreeBase,
  gitOwnerForRoute,
  newWorktreeNames,
  provisionNewChatWorktree,
  setWorkspaceModeFor,
  setWorktreeBase,
  workspaceModeFor
} = await import('./new-chat-worktree')

describe('new chat workspace mode', () => {
  beforeEach(() => {
    localStorage.clear()
    $workspaceModeByFolder.set({})
    startWorkInRepo.mockReset()
    alwaysWorktree = false
    repos = {}
  })

  it('is remembered per folder, ignoring a trailing slash, and persisted', () => {
    expect(workspaceModeFor('/repo')).toBe('local')
    setWorkspaceModeFor('/repo/', 'worktree')
    expect(workspaceModeFor('/repo')).toBe('worktree')
    expect(JSON.parse(localStorage.getItem('hermes.desktop.newChatWorkspaceMode') ?? '{}')).toEqual({
      '/repo': 'worktree'
    })
    setWorkspaceModeFor('/repo', 'local')
    expect(workspaceModeFor('/repo')).toBe('local')
  })

  it('names trees hermes-<hex> on hermes/<hex>', () => {
    expect(newWorktreeNames('ab12cd34')).toEqual({ branch: 'hermes/ab12cd34', name: 'hermes-ab12cd34' })
    expect(newWorktreeNames().name).toMatch(/^hermes-[0-9a-f]{8}$/)
  })

  it('leaves a local folder alone', async () => {
    await expect(provisionNewChatWorktree('/repo', null, 'default')).resolves.toBe('/repo')
    expect(startWorkInRepo).not.toHaveBeenCalled()
  })

  it('makes a retained worktree from the folder branch and returns its path', async () => {
    setWorkspaceModeFor('/repo', 'worktree')
    startWorkInRepo.mockResolvedValue({ branch: 'hermes/x', path: '/repo/.worktrees/hermes-x' })

    await expect(provisionNewChatWorktree('/repo', null, 'omar')).resolves.toBe('/repo/.worktrees/hermes-x')

    const [folder, options, owner] = startWorkInRepo.mock.calls[0]

    expect(folder).toBe('/repo')
    expect(options).toMatchObject({ base: 'main', profile: 'omar', retain: true })
    expect(options.branch).toMatch(/^hermes\/[0-9a-f]{8}$/)
    expect(owner).toBeUndefined()
  })

  it('names the branch from the chat title later, for trees made by this window only', async () => {
    setWorkspaceModeFor('/repo', 'worktree')
    startWorkInRepo.mockResolvedValue({ branch: 'hermes/ab12cd34', path: '/repo/.worktrees/hermes-ab12cd34' })
    renameWorktreeBranchOnTitle.mockReset()

    await provisionNewChatWorktree('/repo', null, 'default')
    await provisionNewChatWorktree('/repo', { connectionId: 'vps', profile: 'p' }, 'default')
    await vi.waitFor(() => expect(renameWorktreeBranchOnTitle).toHaveBeenCalledTimes(1))

    expect(renameWorktreeBranchOnTitle).toHaveBeenCalledWith(
      '/repo/.worktrees/hermes-ab12cd34',
      '/repo',
      'hermes/ab12cd34'
    )
  })

  it("passes the repo's approved setup script to the new tree, and reports on it", async () => {
    setWorkspaceModeFor('/repo', 'worktree')
    approvedSetupScript.mockResolvedValueOnce('pnpm install')
    startWorkInRepo.mockResolvedValue({ branch: 'hermes/x', path: '/repo/.worktrees/hermes-x' })

    await provisionNewChatWorktree('/repo', null, 'default')

    expect(startWorkInRepo.mock.calls[0][1]).toMatchObject({ setup: 'pnpm install' })
    expect(reportSetup).toHaveBeenCalledWith('/repo/.worktrees/hermes-x')
  })

  it("starts from origin's trunk, never the main checkout's feature branch (its old commits would ride along)", async () => {
    setWorkspaceModeFor('/stacked', 'worktree')
    startWorkInRepo.mockResolvedValue({ branch: 'b', path: '/p' })

    await provisionNewChatWorktree('/stacked', null, 'default')

    expect(startWorkInRepo.mock.calls[0][1].base).toBe('origin/main')
    expect(defaultWorktreeBase({ branch: 'feat/x', defaultBranch: null })).toBe('feat/x')
    expect(defaultWorktreeBase(null)).toBeNull()
  })

  it('uses a picked base once, then forgets it', async () => {
    setWorkspaceModeFor('/repo', 'worktree')
    setWorktreeBase('/repo', 'release')
    startWorkInRepo.mockResolvedValue({ branch: 'b', path: '/p' })

    await provisionNewChatWorktree('/repo', null, 'default')
    await provisionNewChatWorktree('/repo', null, 'default')

    expect(startWorkInRepo.mock.calls[0][1].base).toBe('release')
    expect(startWorkInRepo.mock.calls[1][1].base).toBe('main')
  })

  it('gives each chat of a comparison a worktree from its captured base, whatever the folder mode', async () => {
    repos = { '/repo': [tree('/repo', true)] }
    setWorkspaceModeFor('/repo', 'local', 'worktree')
    startWorkInRepo.mockResolvedValue({ branch: 'hermes/x', path: '/repo/.worktrees/hermes-x' })

    await expect(provisionNewChatWorktree('/repo', null, 'default', { base: 'release' })).resolves.toBe(
      '/repo/.worktrees/hermes-x'
    )
    expect(startWorkInRepo.mock.calls[0][1].base).toBe('release')

    // A plain folder has no worktree to give: the chat works in the folder.
    await expect(provisionNewChatWorktree('/Users/me/notes', null, 'default', { base: null })).resolves.toBe(
      '/Users/me/notes'
    )
    expect(startWorkInRepo).toHaveBeenCalledTimes(1)
  })

  it('stops the send when git refuses', async () => {
    setWorkspaceModeFor('/repo', 'worktree')
    startWorkInRepo.mockRejectedValue(new Error('fatal: nope'))

    await expect(provisionNewChatWorktree('/repo', null, 'default')).rejects.toThrow(
      "Couldn't create a worktree: fatal: nope"
    )
  })

  it('follows the profile default in a git folder with no pick of its own', async () => {
    alwaysWorktree = true
    repos = { '/repo': [tree('/repo', true)] }
    startWorkInRepo.mockResolvedValue({ branch: 'hermes/x', path: '/repo/.worktrees/hermes-x' })

    await expect(provisionNewChatWorktree('/repo', null, 'default')).resolves.toBe('/repo/.worktrees/hermes-x')
  })

  it('keeps a folder picked Local local, and a plain folder untouched, under the default', async () => {
    alwaysWorktree = true
    repos = { '/repo': [tree('/repo', true)] }
    setWorkspaceModeFor('/repo', 'local', 'worktree')

    await expect(provisionNewChatWorktree('/repo', null, 'default')).resolves.toBe('/repo')
    await expect(provisionNewChatWorktree('/Users/me', null, 'default')).resolves.toBe('/Users/me')
    expect(startWorkInRepo).not.toHaveBeenCalled()
  })

  it('works inside an existing worktree instead of nesting another under the default', async () => {
    alwaysWorktree = true
    const trees = [tree('/repo', true), tree('/repo/.worktrees/hermes-a')]
    repos = { '/repo/.worktrees/hermes-a/apps/site': trees }

    await expect(provisionNewChatWorktree('/repo/.worktrees/hermes-a/apps/site', null, 'default')).resolves.toBe(
      '/repo/.worktrees/hermes-a/apps/site'
    )
    expect(startWorkInRepo).not.toHaveBeenCalled()
    expect(defaultModeForFolder('/repo', true, trees)).toBe('worktree')
    expect(defaultModeForFolder('/repo/.worktrees/hermes-ab', true, trees)).toBe('worktree')
  })

  it('stores a pick only where it differs from the default, so the folder follows a later change', () => {
    setWorkspaceModeFor('/repo', 'local', 'worktree')
    expect(workspaceModeFor('/repo', 'worktree')).toBe('local')
    expect(JSON.parse(localStorage.getItem('hermes.desktop.newChatWorkspaceMode') ?? '{}')).toEqual({
      '/repo': 'local'
    })

    setWorkspaceModeFor('/repo', 'worktree', 'worktree')
    expect(workspaceModeFor('/repo', 'local')).toBe('local')
    expect(localStorage.getItem('hermes.desktop.newChatWorkspaceMode')).toBe('{}')
  })

  it('routes git to another gateway only for a foreign connection', () => {
    expect(gitOwnerForRoute({ connectionId: 'local', profile: 'default' })).toBeUndefined()
    expect(gitOwnerForRoute({ connectionId: 'vps', profile: 'p', targetProfile: 't' })).toEqual({
      connectionId: 'vps',
      profile: 't'
    })
  })
})
