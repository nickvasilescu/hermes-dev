import { describe, expect, it } from 'vitest'

import type { HermesGitWorktree } from '@/global'

import { hermesTreeOf, insideFolder, insideLinkedWorktree } from './worktree-paths'

const tree = (path: string, isMain = false): HermesGitWorktree => ({
  branch: null,
  detached: false,
  isMain,
  locked: false,
  path
})

describe('worktree paths', () => {
  const trees = [tree('/repo', true), tree('/repo/.worktrees/a')]

  it('finds a folder in or under a linked worktree, never in the main checkout', () => {
    expect(insideLinkedWorktree('/repo/.worktrees/a', trees)).toBe(true)
    expect(insideLinkedWorktree('/repo/.worktrees/a/src/', trees)).toBe(true)
    expect(insideLinkedWorktree('/repo', trees)).toBe(false)
    expect(insideLinkedWorktree('/repo/.worktrees/ab', trees)).toBe(false)
    expect(insideLinkedWorktree('C:\\repo\\.worktrees\\a', [tree('C:/repo/.worktrees/a')])).toBe(true)
  })

  it('matches whole path segments only', () => {
    expect(insideFolder('/repo/src', '/repo')).toBe(true)
    expect(insideFolder('/repo', '/repo/')).toBe(true)
    expect(insideFolder('/repo-docs', '/repo')).toBe(false)
  })

  it('recognises only trees New worktree made, from the tree or a folder in it', () => {
    const made = { name: 'hermes-ab12cd34', root: '/repo', tree: '/repo/.worktrees/hermes-ab12cd34' }

    expect(hermesTreeOf('/repo/.worktrees/hermes-ab12cd34/')).toEqual(made)
    expect(hermesTreeOf('/repo/.worktrees/hermes-ab12cd34/src/app')).toEqual(made)
    expect(hermesTreeOf('/repo/.worktrees/feature-x')).toBeNull()
    expect(hermesTreeOf('/repo/.worktrees/hermes-ab12cd345')).toBeNull()
    expect(hermesTreeOf('/repo')).toBeNull()
  })
})
