import { describe, expect, it } from 'vitest'

import type { HermesShipPr, HermesShipStatus } from '@/global'

import {
  mergeBlocker,
  needsDefaultBranchConfirm,
  resolveShipAction,
  shipActionTone,
  shipMenuItems,
  updateBase,
  updateBlocker
} from './ship-action'

const status = (over: Partial<HermesShipStatus> = {}): HermesShipStatus => ({
  ahead: 0,
  aheadOfDefault: 0,
  behind: 0,
  behindBase: 0,
  branch: 'feat/x',
  changed: 0,
  defaultBranch: 'main',
  ghReady: true,
  hasOrigin: true,
  pr: null,
  upstream: 'origin/feat/x',
  ...over
})

const pr = (over: Partial<HermesShipPr> = {}): HermesShipPr => ({
  additions: 1,
  autoMerge: false,
  baseBranch: 'main',
  changedFiles: 1,
  checks: { failed: 0, items: [], passed: 1, pending: 0, state: 'success' },
  deletions: 0,
  draft: false,
  headBranch: 'feat/x',
  mergeable: 'mergeable',
  number: 12,
  reviewDecision: 'none',
  state: 'open',
  title: 'T',
  url: 'https://github.com/o/r/pull/12',
  ...over
})

const steps = (s: HermesShipStatus) => {
  const action = resolveShipAction(s)

  return action.kind === 'run' ? action.steps : action.kind
}

describe('resolveShipAction', () => {
  it('walks a feature branch from dirty to merged', () => {
    expect(steps(status({ changed: 3, upstream: null }))).toEqual(['commit', 'push', 'pr'])
    expect(steps(status({ aheadOfDefault: 1, upstream: null }))).toEqual(['push', 'pr'])
    expect(steps(status({ ahead: 1, aheadOfDefault: 2 }))).toEqual(['push', 'pr'])
    expect(steps(status({ aheadOfDefault: 2 }))).toEqual(['pr'])
    expect(resolveShipAction(status({ aheadOfDefault: 2, pr: pr() }))).toMatchObject({
      kind: 'merge',
      label: 'Merge PR #12'
    })
    expect(resolveShipAction(status({ pr: pr({ state: 'merged' }) })).kind).toBe('cleanup')
  })

  it('stops at commit & push once a PR is open or on the default branch', () => {
    expect(steps(status({ changed: 1, pr: pr() }))).toEqual(['commit', 'push'])
    expect(steps(status({ branch: 'main', changed: 1, upstream: 'origin/main' }))).toEqual(['commit', 'push'])
    expect(steps(status({ ahead: 2, pr: pr() }))).toEqual(['push'])
  })

  it('without gh never offers a PR step', () => {
    expect(steps(status({ changed: 1, ghReady: false }))).toEqual(['commit', 'push'])
    expect(steps(status({ aheadOfDefault: 1, ghReady: false, upstream: null }))).toEqual(['push'])
  })

  it('only commits while behind or without an origin', () => {
    expect(steps(status({ behind: 1, changed: 1 }))).toEqual(['commit'])
    expect(steps(status({ changed: 1, hasOrigin: false, upstream: null }))).toEqual(['commit'])
  })

  it('pulls when behind, and refuses a diverged branch', () => {
    expect(resolveShipAction(status({ behind: 2 })).kind).toBe('pull')
    expect(resolveShipAction(status({ ahead: 1, behind: 1 }))).toMatchObject({ kind: 'hint', label: 'Sync branch' })
  })

  it('publishes a repo with no origin, or explains why it cannot', () => {
    expect(resolveShipAction(status({ hasOrigin: false, upstream: null })).kind).toBe('publish')
    expect(resolveShipAction(status({ ghReady: false, hasOrigin: false, upstream: null })).kind).toBe('hint')
  })

  it('a PR that cannot merge yet stays a view with the reason', () => {
    expect(
      resolveShipAction(
        status({ pr: pr({ checks: { failed: 0, items: [], passed: 0, pending: 1, state: 'pending' } }) })
      )
    ).toMatchObject({
      hint: 'Checks are still running.',
      kind: 'viewPr'
    })
    expect(resolveShipAction(status({ pr: pr({ draft: true }) })).kind).toBe('viewPr')
  })

  it('repairs before merging (after T3): conflicts update the branch, failing checks go to Hermes', () => {
    const failing = { failed: 1, items: [], passed: 0, pending: 0, state: 'failure' as const }

    expect(resolveShipAction(status({ pr: pr({ mergeable: 'conflicting' }) }))).toMatchObject({
      kind: 'update',
      label: 'Update branch'
    })
    // GitHub runs no checks on a conflicting PR, so conflicts win over a stale failure.
    expect(resolveShipAction(status({ pr: pr({ checks: failing, mergeable: 'conflicting' }) })).kind).toBe('update')
    expect(resolveShipAction(status({ pr: pr({ checks: failing }) })).kind).toBe('fixChecks')
    expect(resolveShipAction(status({ pr: pr({ checks: failing, draft: true }) })).kind).toBe('viewPr')
    expect(resolveShipAction(status({ pr: pr({ autoMerge: true }) }))).toMatchObject({
      hint: expect.stringMatching(/Auto-merge is on/),
      kind: 'viewPr'
    })
  })

  it('is a disabled hint when busy, detached, unavailable, or done', () => {
    expect(resolveShipAction(status(), true).kind).toBe('hint')
    expect(resolveShipAction(null).kind).toBe('hint')
    expect(resolveShipAction(status({ branch: null })).kind).toBe('hint')
    expect(resolveShipAction(status()).kind).toBe('hint')
    expect(resolveShipAction(status({ upstream: null })).kind).toBe('hint')
  })
})

describe('mergeBlocker', () => {
  it('names the first reason in order: draft, conflicts, failing, running, changes requested', () => {
    expect(mergeBlocker(pr())).toBeNull()
    expect(mergeBlocker(pr({ draft: true, mergeable: 'conflicting' }))).toMatch(/Draft/)
    expect(mergeBlocker(pr({ mergeable: 'conflicting' }))).toMatch(/conflicts/)
    expect(mergeBlocker(pr({ checks: { failed: 0, items: [], passed: 0, pending: 1, state: 'pending' } }))).toMatch(
      /running/
    )
    expect(mergeBlocker(pr({ reviewDecision: 'changes_requested' }))).toMatch(/requested changes/)
  })
})

describe('needsDefaultBranchConfirm', () => {
  it('guards pushes and PRs from the default branch only', () => {
    const main = status({ branch: 'main', upstream: 'origin/main' })

    expect(needsDefaultBranchConfirm(main, ['commit', 'push'])).toBe(true)
    expect(needsDefaultBranchConfirm(main, ['commit'])).toBe(false)
    expect(needsDefaultBranchConfirm(status(), ['commit', 'push', 'pr'])).toBe(false)
  })
})

describe('shipMenuItems', () => {
  it('lists every action and disables the ones that cannot run', () => {
    const items = shipMenuItems(status())
    const byId = Object.fromEntries(items.map(item => [item.id, item]))

    expect(items.map(item => item.id)).toEqual(['commit', 'push', 'pull', 'update', 'createPr', 'newBranch', 'review'])
    expect(byId.commit.disabled).toBeTruthy()
    expect(byId.push.disabled).toBeTruthy()
    expect(byId.newBranch.disabled).toBeUndefined()
  })

  it('offers merge, ready and clean up from the PR state', () => {
    const draft = shipMenuItems(status({ pr: pr({ draft: true }) })).map(item => item.id)

    expect(draft).toContain('ready')
    expect(draft).toContain('merge')
    expect(shipMenuItems(status({ pr: pr({ state: 'merged' }) })).map(item => item.id)).toContain('cleanup')
    expect(shipMenuItems(status({ hasOrigin: false, upstream: null })).map(item => item.id)).toContain('publish')
  })
})

describe('updateBlocker', () => {
  it('offers Update branch only on a clean feature branch that is behind or conflicting', () => {
    expect(updateBlocker(status({ behindBase: 3 }))).toBeUndefined()
    expect(updateBlocker(status({ pr: pr({ mergeable: 'conflicting' }) }))).toBeUndefined()
    expect(updateBlocker(status())).toMatch(/up to date with main/)
    expect(updateBlocker(status({ behindBase: 3, changed: 1 }))).toMatch(/Commit/)
    expect(updateBlocker(status({ behindBase: 3, branch: 'main' }))).toMatch(/feature branch/)
  })

  it("rebases onto the PR's own base, else the default branch", () => {
    expect(updateBase(status({ pr: pr({ baseBranch: 'release' }) }))).toBe('release')
    expect(updateBase(status())).toBe('main')
  })
})

describe('PR repair menu items', () => {
  it('lists resolve, fix and cancel auto-merge only while they apply', () => {
    const ids = (p: HermesShipPr) => shipMenuItems(status({ pr: p })).map(item => item.id)
    const failing = { failed: 1, items: [], passed: 0, pending: 0, state: 'failure' as const }

    expect(ids(pr())).not.toEqual(expect.arrayContaining(['resolve']))
    expect(ids(pr({ mergeable: 'conflicting' }))).toContain('resolve')
    expect(ids(pr({ checks: failing }))).toContain('fixChecks')
    expect(ids(pr({ autoMerge: true }))).toContain('cancelAutoMerge')
    expect(ids(pr({ mergeable: 'conflicting', state: 'merged' }))).not.toContain('resolve')
  })
})

describe('shipActionTone', () => {
  it('maps urgency to destructive, warning, ready, action and quiet tones', () => {
    const failing = { failed: 1, items: [], passed: 0, pending: 0, state: 'failure' as const }
    const pending = { failed: 0, items: [], passed: 0, pending: 1, state: 'pending' as const }

    const toneOf = (s: HermesShipStatus) => shipActionTone(resolveShipAction(s), s)

    expect(toneOf(status({ pr: pr({ mergeable: 'conflicting' }) }))).toBe('destructive')
    expect(toneOf(status({ pr: pr({ checks: failing }) }))).toBe('destructive')
    expect(toneOf(status({ pr: pr({ reviewDecision: 'changes_requested' }) }))).toBe('warning')
    expect(toneOf(status({ pr: pr() }))).toBe('ready')
    expect(toneOf(status({ changed: 2 }))).toBe('action')
    expect(toneOf(status({ behind: 1 }))).toBe('action')
    expect(toneOf(status({ pr: pr({ checks: pending }) }))).toBe('quiet')
    expect(toneOf(status())).toBe('quiet')
  })
})
