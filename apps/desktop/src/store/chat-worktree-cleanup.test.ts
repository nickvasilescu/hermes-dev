// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const repoStatus = vi.fn()
const removeWorktreePath = vi.fn()
const notify = vi.fn()

vi.mock('@/lib/desktop-git', () => ({ desktopGit: () => ({ repoStatus }) }))
vi.mock('@/api/client', () => ({ getApiRequestConnection: () => null }))
vi.mock('./projects', () => ({ removeWorktreePath: (...args: unknown[]) => removeWorktreePath(...args) }))
vi.mock('./notifications', () => ({ notify: (input: unknown) => notify(input), notifyError: vi.fn() }))
vi.mock('./session', () => ({ $sessions: { get: () => [] } }))

const { cleanUpChatWorktree } = await import('./chat-worktree-cleanup')
const { $removedWorktreeBranches } = await import('./chat-worktree-restore')

const TREE = '/repo/.worktrees/hermes-ab12cd34'
const row = (cwd: string, id = 'a') => ({ connection_id: undefined, cwd, id })

describe('chat worktree cleanup', () => {
  beforeEach(() => {
    repoStatus.mockReset()
    removeWorktreePath.mockReset().mockResolvedValue(undefined)
    notify.mockReset()
  })

  it('removes a clean, unshared tree and keeps the branch', async () => {
    repoStatus.mockResolvedValue({ branch: 'hermes/ab12cd34', changed: 0 })

    await expect(cleanUpChatWorktree(row(TREE), null, [])).resolves.toBe('removed')
    expect(removeWorktreePath).toHaveBeenCalledWith('/repo', TREE)
    expect(notify.mock.calls[0][0].message).toContain('Branch hermes/ab12cd34 is kept')
    // Remembered, so reopening a chat in that tree can put it back on the same branch.
    expect($removedWorktreeBranches.get()[TREE]).toBe('hermes/ab12cd34')
  })

  it('keeps a tree another chat still works in', async () => {
    await expect(cleanUpChatWorktree(row(TREE), null, [row(`${TREE}/src`, 'b')])).resolves.toBe('shared')
    expect(repoStatus).not.toHaveBeenCalled()
  })

  it('keeps a dirty tree and offers a forced removal', async () => {
    repoStatus.mockResolvedValue({ branch: 'hermes/ab12cd34', changed: 2 })

    await expect(cleanUpChatWorktree(row(TREE), null, [])).resolves.toBe('kept-dirty')
    expect(removeWorktreePath).not.toHaveBeenCalled()

    notify.mock.calls[0][0].action.onClick()
    expect(removeWorktreePath).toHaveBeenCalledWith('/repo', TREE, { force: true })
  })

  it('falls back to the listed row when the delete had no explicit one', async () => {
    repoStatus.mockResolvedValue({ branch: 'hermes/ab12cd34', changed: 0 })

    await expect(cleanUpChatWorktree(undefined, { session: row(TREE) }, [])).resolves.toBe('removed')
  })

  it('leaves other folders and remote rows alone', async () => {
    await expect(cleanUpChatWorktree(row('/repo'), null, [])).resolves.toBe('skipped')
    await expect(cleanUpChatWorktree({ ...row(TREE), connection_id: 'vps' }, null, [])).resolves.toBe('skipped')
    expect(repoStatus).not.toHaveBeenCalled()
  })
})
