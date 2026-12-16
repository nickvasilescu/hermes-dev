// @vitest-environment jsdom
import { atom, type WritableAtom } from 'nanostores'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { HermesShipStatus } from '@/global'
import type { SessionInfo } from '@/types/hermes'

const shipStatus = vi.fn()
const removeWorktreePath = vi.fn()
const notify = vi.fn()
const notifyError = vi.fn()

vi.mock('@/lib/desktop-git', () => ({
  desktopGit: () => ({ repoStatus: vi.fn(), ship: { status: shipStatus }, worktreeRestore: vi.fn() })
}))
vi.mock('@/api/client', () => ({ getApiRequestConnection: () => null }))
vi.mock('./projects', () => ({ removeWorktreePath: (...args: unknown[]) => removeWorktreePath(...args) }))
vi.mock('./notifications', () => ({
  dismissNotification: vi.fn(),
  notify: (input: unknown) => notify(input),
  notifyError: (...args: unknown[]) => notifyError(...args)
}))
vi.mock('./session', () => ({
  $selectedStoredSessionId: atom<null | string>(null),
  $sessions: atom<SessionInfo[]>([])
}))
vi.mock('./session-dot-state', () => ({
  $sessionDotStateById: atom<Record<string, string>>({}),
  hasLiveTurn: (state: string) => ['background', 'delegating', 'needs-input', 'stalled', 'working'].includes(state)
}))
vi.mock('./session-states', () => ({ $sessionTiles: atom<{ storedSessionId: string }[]>([]) }))
vi.mock('./worktree-branch-names', () => ({ $renamedBranches: atom<Record<string, string>>({}) }))

const { sessionRowKey } = await import('@/app/chat/sidebar/simplified-session-identity')
const { $removedWorktreeBranches } = await import('./chat-worktree-restore')
const { $pullRequestsByBranch, branchPrKey } = await import('./pull-requests')
const { $selectedStoredSessionId, $sessions } = await import('./session')
const $dots = (await import('./session-dot-state')).$sessionDotStateById as unknown as WritableAtom<
  Record<string, string>
>
const { $sessionTiles } = await import('./session-states')
const { $sessionTriage, resetSessionTriageForTests, settleSessions } = await import('./session-triage')
const { cleanUpSettledWorktree, factsRefusal, resetSettledWorktreeCleanupForTests } =
  await import('./settled-worktree-cleanup')

const REPO = '/Users/me/code/acme-web'
const TREE = `${REPO}/.worktrees/hermes-ab12cd34`
const NOW = Date.UTC(2026, 11, 10, 12)

function chat(id: string, cwd = TREE): SessionInfo {
  return {
    cwd,
    ended_at: null,
    git_branch: 'hermes/ab12cd34',
    git_repo_root: REPO,
    id,
    input_tokens: 0,
    is_active: false,
    last_active: (NOW - 60_000) / 1000,
    message_count: 4,
    model: null,
    output_tokens: 0,
    preview: null,
    source: 'desktop',
    started_at: (NOW - 120_000) / 1000,
    title: 'Fix login',
    tool_call_count: 0
  } as SessionInfo
}

function status(patch: Partial<HermesShipStatus> = {}): HermesShipStatus {
  return {
    ahead: 0,
    aheadOfDefault: 2,
    behind: 0,
    behindBase: 0,
    branch: 'hermes/fix-login',
    changed: 0,
    defaultBranch: 'main',
    ghReady: true,
    hasOrigin: true,
    pr: { state: 'merged' } as HermesShipStatus['pr'],
    upstream: null,
    ...patch
  }
}

const settle = (row: SessionInfo) => settleSessions([sessionRowKey(row)], NOW)

describe('settled chat worktree cleanup', () => {
  beforeEach(() => {
    resetSessionTriageForTests()
    resetSettledWorktreeCleanupForTests()
    shipStatus.mockReset().mockResolvedValue(status())
    removeWorktreePath.mockReset().mockResolvedValue(undefined)
    notify.mockReset()
    notifyError.mockReset()
    $sessions.set([])
    $dots.set({})
    $selectedStoredSessionId.set(null)
    $sessionTiles.set([])
    $pullRequestsByBranch.set({})
    $removedWorktreeBranches.set({})
  })

  it('removes a settled chat tree whose PR merged, keeps and remembers the branch', async () => {
    const row = chat('a')
    settle(row)

    await expect(cleanUpSettledWorktree(row, [row], NOW)).resolves.toBe('removed')
    expect(removeWorktreePath).toHaveBeenCalledWith(REPO, TREE)
    expect(notify.mock.calls[0][0]).toMatchObject({ title: 'Worktree removed' })
    expect(notify.mock.calls[0][0].message).toContain('Branch hermes/fix-login is kept.')
    expect($removedWorktreeBranches.get()).toEqual({ [TREE]: 'hermes/fix-login' })
  })

  it('leaves a chat that is not settled', async () => {
    await expect(cleanUpSettledWorktree(chat('a'), [], NOW)).resolves.toBe('not-settled')
    expect(shipStatus).not.toHaveBeenCalled()
  })

  it('leaves folders New worktree did not make, and other machines', async () => {
    const plain = chat('a', REPO)
    const remote = { ...chat('b'), connection_id: 'vps' }
    settle(plain)
    settle(remote)

    await expect(cleanUpSettledWorktree(plain, [], NOW)).resolves.toBe('not-worktree')
    await expect(cleanUpSettledWorktree(remote, [], NOW)).resolves.toBe('not-local')
  })

  it('keeps a tree another chat works in', async () => {
    const row = chat('a')
    settle(row)

    await expect(cleanUpSettledWorktree(row, [row, chat('b', `${TREE}/packages/api`)], NOW)).resolves.toBe('shared')
    expect(removeWorktreePath).not.toHaveBeenCalled()
  })

  it('keeps a tree while a run is going in it', async () => {
    const row = chat('a')
    settleSessions([sessionRowKey(row)], NOW)
    $dots.set({ a: 'background' })

    await expect(cleanUpSettledWorktree(row, [row], NOW)).resolves.toBe('busy')
  })

  it('keeps the tree of the chat open in front of the user', async () => {
    const row = chat('a')
    settle(row)
    $selectedStoredSessionId.set('a')

    await expect(cleanUpSettledWorktree(row, [row], NOW)).resolves.toBe('open')
  })

  it('keeps a dirty tree, and one whose PR is still open', async () => {
    const row = chat('a')
    settle(row)
    shipStatus.mockResolvedValueOnce(status({ changed: 3 }))

    await expect(cleanUpSettledWorktree(row, [row], NOW)).resolves.toBe('dirty')

    resetSettledWorktreeCleanupForTests()
    shipStatus.mockResolvedValueOnce(status({ pr: { state: 'open' } as HermesShipStatus['pr'] }))

    await expect(cleanUpSettledWorktree(row, [row], NOW)).resolves.toBe('not-merged')
    expect(removeWorktreePath).not.toHaveBeenCalled()
  })

  it('takes the merge from the sidebar PR store when gh is quiet about it', async () => {
    const row = chat('a')
    settle(row)
    shipStatus.mockResolvedValue(status({ pr: null }))
    $pullRequestsByBranch.set({
      [branchPrKey(REPO, 'hermes/fix-login')]: {
        branch: 'hermes/fix-login',
        draft: false,
        number: 7,
        state: 'merged',
        title: 'Fix login',
        url: 'https://github.com/acme/web/pull/7'
      }
    })

    await expect(cleanUpSettledWorktree(row, [row], NOW)).resolves.toBe('removed')
  })

  it('leaves a tree git refuses to remove quietly, and retries it only on the slow clock', async () => {
    // Another session's `git worktree lock` keeps refusing, while the PR store keeps saying merged.
    const row = chat('a')
    settle(row)
    $pullRequestsByBranch.set({
      [branchPrKey(REPO, 'hermes/ab12cd34')]: {
        branch: 'hermes/ab12cd34',
        draft: false,
        number: 7,
        state: 'merged',
        title: 'Fix login',
        url: 'https://github.com/acme/web/pull/7'
      }
    })
    removeWorktreePath.mockRejectedValue(new Error('fatal: cannot remove a locked working tree'))

    await expect(cleanUpSettledWorktree(row, [row], NOW)).resolves.toBe('refused')
    await expect(cleanUpSettledWorktree(row, [row], NOW + 20_000)).resolves.toBe('waiting')
    expect(removeWorktreePath).toHaveBeenCalledTimes(1)
    expect(notifyError).not.toHaveBeenCalled()
    expect(notify).not.toHaveBeenCalled()

    // The lock is gone by the slow recheck: the tree goes then.
    removeWorktreePath.mockResolvedValue(undefined)

    await expect(cleanUpSettledWorktree(row, [row], NOW + 3 * 60_000)).resolves.toBe('removed')
    expect(notify.mock.calls[0][0]).toMatchObject({ title: 'Worktree removed' })
  })

  it('does not ask git again right away, and drops a result the user overtook', async () => {
    const row = chat('a')
    settle(row)
    shipStatus.mockResolvedValueOnce(status({ pr: { state: 'open' } as HermesShipStatus['pr'] }))

    await cleanUpSettledWorktree(row, [row], NOW)
    await expect(cleanUpSettledWorktree(row, [row], NOW + 1_000)).resolves.toBe('waiting')
    expect(shipStatus).toHaveBeenCalledTimes(1)

    // The user unsettles the chat while git is answering: nothing is removed.
    resetSettledWorktreeCleanupForTests()
    shipStatus.mockImplementationOnce(async () => {
      $sessionTriage.set({})

      return status()
    })

    await expect(cleanUpSettledWorktree(row, [row], NOW)).resolves.toBe('not-settled')
    expect(removeWorktreePath).not.toHaveBeenCalled()
  })

  it('falls back to "inside the default branch" only without PR data', () => {
    const facts = { branch: 'hermes/x', changed: 0, inDefault: true, prKnown: false, prMerged: false }

    expect(factsRefusal(facts)).toBeNull()
    expect(factsRefusal({ ...facts, prKnown: true })).toBe('not-merged')
    expect(factsRefusal({ ...facts, inDefault: false })).toBe('not-merged')
    expect(factsRefusal({ ...facts, branch: null })).toBe('no-branch')
    expect(factsRefusal(null)).toBe('gone')
  })
})
