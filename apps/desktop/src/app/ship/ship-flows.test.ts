// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'

import type { HermesShipUpdateResult } from '@/global'
import { $notifications } from '@/store/notifications'

import { describeUpdate, parsePrDraft, retryOnIndexLock, shipUpdateBranch, suggestBranchName } from './ship-flows'

vi.mock('@/lib/oneshot', () => ({ requestOneShot: vi.fn() }))

const updateBranch = vi.fn()
const composerInserts: string[] = []

vi.mock('@/lib/desktop-git', () => ({
  desktopGit: () => ({ review: {}, ship: { status: async () => null, updateBranch } })
}))
vi.mock('@/app/chat/composer/focus', () => ({
  requestComposerFocus: vi.fn(),
  requestComposerInsertAcked: async (text: string) => {
    composerInserts.push(text)

    return true
  }
}))

const result = (over: Partial<HermesShipUpdateResult>): HermesShipUpdateResult => ({
  base: 'origin/main',
  conflicts: [],
  dropped: 0,
  pushed: false,
  replayed: 0,
  restackedFrom: null,
  status: 'updated',
  ...over
})

const lastToast = () => $notifications.get().at(-1)?.message ?? $notifications.get()[0]?.message

describe('describeUpdate', () => {
  it('says what moved, what a squash restack dropped, and the push', () => {
    expect(describeUpdate(result({ dropped: 9, pushed: true, replayed: 1, restackedFrom: 2 }))).toBe(
      'Rebased 1 commit onto origin/main · dropped 9 commits already merged in PR #2 · pushed'
    )
    expect(describeUpdate(result({ replayed: 3 }))).toBe('Rebased 3 commits onto origin/main')
    expect(describeUpdate(result({ status: 'up-to-date' }))).toBe('Already up to date with origin/main')
  })
})

describe('shipUpdateBranch', () => {
  const pr = {
    baseBranch: 'main',
    checks: { failed: 0, items: [], passed: 0, pending: 0, state: 'none' as const },
    headBranch: 'hermes/x',
    number: 3,
    url: 'https://github.com/me/app/pull/3'
  }

  it('rebases onto the base it was given and reports the result', async () => {
    updateBranch.mockResolvedValueOnce(result({ pushed: true, replayed: 2 }))

    await shipUpdateBranch({ cwd: '/repo', sessionId: 's' }, { base: 'main', branch: 'hermes/x', pr })

    expect(updateBranch).toHaveBeenLastCalledWith('/repo', { base: 'main' })
    expect(lastToast()).toBe('Rebased 2 commits onto origin/main · pushed')
  })

  it('hands real conflicts to the agent as a task in the composer, never sending it', async () => {
    composerInserts.length = 0
    updateBranch.mockResolvedValueOnce(result({ conflicts: ['src/a.ts'], status: 'conflicts' }))

    await shipUpdateBranch({ cwd: '/repo', sessionId: 's' }, { base: 'main', branch: 'hermes/x', pr })

    expect(composerInserts).toHaveLength(1)
    expect(composerInserts[0]).toContain('PR #3')
    expect(composerInserts[0]).toContain('src/a.ts')
    expect(lastToast()).toMatch(/1 file conflict\. The rebase was undone/)
  })
})

describe('retryOnIndexLock', () => {
  it('waits out a held index.lock, then succeeds', async () => {
    const work = vi
      .fn()
      .mockRejectedValueOnce(new Error("fatal: Unable to create '/r/.git/index.lock': File exists."))
      .mockResolvedValueOnce('done')

    await expect(retryOnIndexLock(work)).resolves.toBe('done')
    expect(work).toHaveBeenCalledTimes(2)
  })

  it('fails at once on any other error, and after the last attempt on a lock', async () => {
    const other = vi.fn().mockRejectedValue(new Error('nothing to commit'))

    await expect(retryOnIndexLock(other)).rejects.toThrow('nothing to commit')
    expect(other).toHaveBeenCalledTimes(1)

    const locked = vi.fn().mockRejectedValue(new Error('index.lock exists'))

    await expect(retryOnIndexLock(locked, 2)).rejects.toThrow('index.lock')
    expect(locked).toHaveBeenCalledTimes(2)
  })
})

describe('parsePrDraft', () => {
  it('takes the first line as the title and the rest as the body', () => {
    expect(parsePrDraft('\n# Title: "Add the thing"\n\nSummary.\n\n## Changes\n- a')).toEqual({
      body: 'Summary.\n\n## Changes\n- a',
      title: 'Add the thing'
    })
    expect(parsePrDraft('   ')).toEqual({ body: '', title: '' })
  })
})

describe('suggestBranchName', () => {
  it('slugs the chat title under hermes/, else a short random name', () => {
    expect(suggestBranchName('Fix the login page!')).toBe('hermes/fix-the-login-page')
    expect(suggestBranchName('')).toMatch(/^hermes\/[0-9a-f]+$/)
  })
})
