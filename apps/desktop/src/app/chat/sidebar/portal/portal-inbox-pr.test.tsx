// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { RootTooltipProvider } from '@/components/ui/tooltip'
import type { HermesBranchPullRequest, HermesRepoStatus, HermesShipPr, HermesShipStatus } from '@/global'
import { inboxPrHint } from '@/lib/inbox-pr-hint'
import { $folderBranches } from '@/store/chat-branches'
import { $repoStatusByCwd } from '@/store/coding-status'
import { $prBranchBySession, $pullRequestsByBranch, branchPrKey, cloudLinkedPr } from '@/store/pull-requests'
import { $shipStatusByCwd } from '@/store/ship-status-cache'
import type { SessionInfo } from '@/types/hermes'

import { InboxCardDetail } from './portal-inbox-pr'

const REPO = '/Users/me/code/acme-web'
const TREE = `${REPO}/.worktrees/hermes-ab12cd34`

const row = {
  cwd: TREE,
  git_branch: 'feat/login',
  git_repo_root: REPO,
  id: 'chat-1',
  profile: 'default'
} as SessionInfo

const branchPr = (over: Partial<HermesBranchPullRequest> = {}): HermesBranchPullRequest => ({
  branch: 'feat/login',
  checks: 'success',
  draft: false,
  number: 12,
  state: 'open',
  title: 'Fix login',
  url: 'https://github.com/me/acme-web/pull/12',
  ...over
})

const shipPr = (over: Partial<HermesShipPr> = {}): HermesShipPr => ({
  additions: 3,
  autoMerge: false,
  baseBranch: 'main',
  changedFiles: 1,
  checks: { failed: 0, items: [], passed: 2, pending: 0, state: 'success' },
  deletions: 1,
  draft: false,
  headBranch: 'feat/login',
  mergeable: 'mergeable',
  number: 12,
  reviewDecision: 'none',
  state: 'open',
  title: 'Fix login',
  url: 'https://github.com/me/acme-web/pull/12',
  ...over
})

const shipStatus = (pr: HermesShipPr | null, changed = 0) => ({ changed, pr }) as HermesShipStatus

const renderCard = (detail = 'feat/login', session = row) =>
  render(
    <RootTooltipProvider>
      <InboxCardDetail detail={detail} row={session} />
    </RootTooltipProvider>
  )

beforeEach(() => {
  $pullRequestsByBranch.set({})
  $prBranchBySession.set({})
  $repoStatusByCwd.set({})
  $shipStatusByCwd.set({})
  $folderBranches.set({})
})

afterEach(cleanup)

describe('Inbox card next-step hints', () => {
  it('derives the live Cloud badge destination from its displayed repository and number', () => {
    const link = { number: 12, repo: 'other/app', source: 'ship' as const, url: 'https://example.org/wrong' }
    const cloud = { ...row, cloud_workspace: true, linked_prs: [link] }
    expect(cloudLinkedPr(cloud)?.url).toBe('https://github.com/other/app/pull/12')
    expect(cloudLinkedPr({ ...cloud, linked_prs: [{ ...link, repo: '../app' }] })).toBeUndefined()
    expect(cloudLinkedPr({ ...cloud, linked_prs: [{ ...link, number: -1 }] })).toBeUndefined()
  })

  it('shows only an explicit Cloud link, never host worktree status, even for the same PR number', () => {
    const cloud = { ...row, cloud_workspace: true }
    const key = branchPrKey(REPO, 'feat/login')
    $prBranchBySession.set({ [row.id]: key })
    $pullRequestsByBranch.set({ [key]: branchPr({ checks: 'failure' }) })
    $folderBranches.set({ [TREE]: { branch: 'feat/login', root: REPO } })
    $repoStatusByCwd.set({ [TREE]: { added: 42, changed: 3, removed: 11 } as HermesRepoStatus })
    $shipStatusByCwd.set({ [TREE]: shipStatus(shipPr({ reviewDecision: 'changes_requested' }), 3) })
    expect(renderCard('', cloud).container.textContent).toBe('')

    const linked = {
      number: 12,
      repo: 'other/app',
      source: 'ship' as const,
      url: 'https://github.com/other/app/pull/12'
    }
    const { container } = renderCard('', { ...cloud, linked_prs: [linked] })
    expect(container.querySelector('[data-pr-link]')?.textContent).toContain('12')
    expect(container.querySelector('[data-slot="inbox-card-uncommitted"]')).toBeNull()
    expect(container.querySelector('[data-hint]')?.textContent).toBe('open')
  })

  it('shows the PR and the step it waits on, from the cached PR store', () => {
    $pullRequestsByBranch.set({ [branchPrKey(REPO, 'feat/login')]: branchPr({ checks: 'failure' }) })

    const { container } = renderCard()

    expect(container.querySelector('[data-pr-link]')?.textContent).toContain('12')
    expect(container.querySelector('[data-pr-mark="blocked"]')).not.toBeNull()
    expect(container.querySelector('[data-hint]')?.textContent).toBe('checks failing')
    expect(container.querySelector('[data-hint]')?.getAttribute('data-tone')).toBe('danger')
    expect(container.textContent).toContain('feat/login')
  })

  it("reads review, counts and mergeability from the header's cached ship status for the same PR", () => {
    $pullRequestsByBranch.set({ [branchPrKey(REPO, 'feat/login')]: branchPr() })
    $shipStatusByCwd.set({ [TREE]: shipStatus(shipPr({ reviewDecision: 'changes_requested' })) })

    const { container, rerender } = renderCard()

    expect(container.querySelector('[data-hint]')?.textContent).toBe('changes requested')
    expect(container.querySelector('[data-hint]')?.getAttribute('data-tone')).toBe('warning')

    $shipStatusByCwd.set({ [TREE]: shipStatus(shipPr({ reviewDecision: 'approved' })) })
    rerender(
      <RootTooltipProvider>
        <InboxCardDetail detail="feat/login" row={row} />
      </RootTooltipProvider>
    )

    expect(container.querySelector('[data-hint]')?.textContent).toBe('ready to merge')
    expect(container.querySelector('[data-hint]')?.getAttribute('data-tone')).toBe('ready')
    // Green open PR omits the redundant green check dot (bb quiet badge rule).
    expect(container.querySelector('.ship-checks-dot')).toBeNull()

    $shipStatusByCwd.set({
      [TREE]: shipStatus(shipPr({ checks: { failed: 2, items: [], passed: 1, pending: 0, state: 'failure' } }))
    })
    rerender(
      <RootTooltipProvider>
        <InboxCardDetail detail="feat/login" row={row} />
      </RootTooltipProvider>
    )

    expect(container.querySelector('[data-hint]')?.textContent).toBe('2 failing')
    expect(container.querySelector('[data-hint]')?.getAttribute('data-tone')).toBe('danger')
  })

  it('marks uncommitted work with diff tally or file count from cached repo status', () => {
    $repoStatusByCwd.set({ [TREE]: { changed: 3 } as HermesRepoStatus })

    const { container, rerender } = renderCard('')

    expect(container.querySelector('[data-slot="inbox-card-uncommitted"]')?.textContent).toBe('3 uncommitted')
    expect(container.querySelector('[data-hint]')).toBeNull()

    $repoStatusByCwd.set({ [TREE]: { added: 42, changed: 3, removed: 11 } as HermesRepoStatus })
    rerender(
      <RootTooltipProvider>
        <InboxCardDetail detail="" row={row} />
      </RootTooltipProvider>
    )

    expect(container.querySelector('[data-slot="inbox-card-uncommitted"]')?.textContent).toBe('+42 −11')
  })

  it('says nothing extra for a clean folder with no PR', () => {
    $repoStatusByCwd.set({ [TREE]: { changed: 0 } as HermesRepoStatus })

    const { container } = renderCard()

    expect(container.querySelector('.portal-inbox-hint')).toBeNull()
    expect(container.textContent).toBe('feat/login')
  })

  it("finds the PR through the chat's live worktree when the row carries no branch or repo", () => {
    // Session rows from the backend rarely carry git_branch / git_repo_root.
    $pullRequestsByBranch.set({ [branchPrKey(REPO, 'feat/login')]: branchPr({ state: 'merged' }) })
    $folderBranches.set({ [TREE]: { branch: 'feat/login', root: REPO } })

    const { container } = render(
      <RootTooltipProvider>
        <InboxCardDetail detail="" row={{ ...row, git_branch: null, git_repo_root: null } as SessionInfo} />
      </RootTooltipProvider>
    )

    expect(container.querySelector('[data-hint]')?.textContent).toBe('merged')
  })

  it('names each PR state', () => {
    const label = (pr: Partial<HermesBranchPullRequest>, ship?: Partial<HermesShipPr>) =>
      inboxPrHint(branchPr(pr), ship ? shipPr(ship) : null).label

    expect(label({ state: 'merged' })).toBe('merged')
    expect(label({ state: 'closed' })).toBe('closed')
    expect(label({ draft: true })).toBe('draft')
    expect(label({ checks: 'pending' })).toBe('checks running')
    expect(
      inboxPrHint(branchPr({ checks: 'pending' }), shipPr({ checks: { failed: 0, items: [], passed: 0, pending: 3, state: 'pending' } }))
    ).toEqual({ id: 'checksPending', label: '3 running', tone: 'running' })
    expect(inboxPrHint(branchPr(), shipPr(), 2)).toEqual({ id: 'behindBase', label: 'behind main', tone: 'warning' })
    expect(label({ checks: 'success' })).toBe('checks passed')
    expect(label({ checks: 'none' })).toBe('open')
    expect(label({}, { mergeable: 'conflicting' })).toBe('conflicts')
    expect(label({}, { reviewDecision: 'review_required' })).toBe('checks passed')
    // Another PR's ship status (the folder moved on to a new PR) is not this card's.
    expect(label({ checks: 'success' }, { number: 99, reviewDecision: 'changes_requested' })).toBe('checks passed')
  })
})
