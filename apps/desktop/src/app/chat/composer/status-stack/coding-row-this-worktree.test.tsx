// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { atom } from 'nanostores'
import { afterEach, describe, expect, it, vi } from 'vitest'

const tree = (path: string, branch: string, isMain = false) => ({
  branch,
  detached: false,
  isMain,
  locked: false,
  path
})

vi.mock('@/store/coding-status', () => ({
  openWorktreeDialog: () => undefined,
  registerRepoStatusCwd: () => undefined,
  repoStatusForCwd: () =>
    atom({ added: 0, ahead: 0, behind: 0, branch: 'hermes/ab12', defaultBranch: 'main', detached: false, removed: 0 }),
  repoWorktreesForCwd: () =>
    atom([
      tree('/repo', 'main', true),
      tree('/repo/.worktrees/hermes-ab12', 'hermes/ab12'),
      tree('/repo/.worktrees/b', 'b')
    ])
}))

const { CodingStatusRow } = await import('./coding-row')

const openMenu = (container: HTMLElement) => fireEvent.contextMenu(container.querySelector('.coding-status-bar')!)

describe('CodingStatusRow: New chat in this worktree (after T3)', () => {
  afterEach(() => cleanup())

  it('opens another chat in the worktree this chat already works in', () => {
    const onOpenWorktree = vi.fn()
    const { container } = render(
      <CodingStatusRow
        onBranchOff={async () => undefined}
        onOpenWorktree={onOpenWorktree}
        repoPath="/repo/.worktrees/hermes-ab12"
      />
    )

    openMenu(container)
    fireEvent.click(screen.getByText('New chat in this worktree'))

    expect(onOpenWorktree).toHaveBeenCalledWith('/repo/.worktrees/hermes-ab12')
  })

  it('is not offered in the main checkout', () => {
    const { container } = render(
      <CodingStatusRow onBranchOff={async () => undefined} onOpenWorktree={() => undefined} repoPath="/repo" />
    )

    openMenu(container)

    expect(screen.queryByText('New chat in this worktree')).toBeNull()
  })
})
