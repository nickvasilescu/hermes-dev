// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { HermesBranchPullRequest } from '@/global'
import type { SessionInfo } from '@/types/hermes'

const notify = vi.fn()
const prList = vi.fn()

vi.mock('@/store/notifications', () => ({
  dismissNotification: vi.fn(),
  notify: (input: unknown) => notify(input),
  notifyError: vi.fn()
}))
vi.mock('@/lib/desktop-git', () => ({ desktopGit: () => ({ review: { prList } }), desktopGitFor: () => null }))

const { sessionRowKey } = await import('@/app/chat/sidebar/simplified-session-identity')
const { branchPrKey } = await import('./pull-requests')
const {
  $sessionTriage,
  resetSessionTriageForTests,
  sessionTriageState,
  settleSessions,
  undoLastTriage,
  unsettleSessions
} = await import('./session-triage')
const {
  $prAutoSettled,
  applyPrAutoSettle,
  PR_WATCH_INTERVAL_MS,
  prWatchLookups,
  refreshWatchedPullRequests,
  resetPrAutoSettleForTests
} = await import('./pr-auto-settle')
const { parsePrSettleConfig, prCloseSettles } = await import('./pr-settle-config')

type Facts = Parameters<typeof applyPrAutoSettle>[0]

const REPO = '/Users/me/code/acme-web'
const NOW = Date.UTC(2026, 11, 10, 12)

function chat(id: string, branch: string, fields: Partial<SessionInfo> = {}): SessionInfo {
  return {
    cwd: `${REPO}/.worktrees/${id}`,
    ended_at: null,
    git_branch: branch,
    git_repo_root: REPO,
    id,
    input_tokens: 0,
    is_active: false,
    last_active: (NOW - 60_000) / 1000,
    message_count: 4,
    model: null,
    output_tokens: 0,
    preview: null,
    profile: 'default',
    source: 'desktop',
    started_at: (NOW - 3_600_000) / 1000,
    title: id,
    tool_call_count: 0,
    ...fields
  } as SessionInfo
}

function pr(branch: string, number: number, state: string): HermesBranchPullRequest {
  return {
    branch,
    draft: false,
    number,
    state,
    title: `PR ${number}`,
    url: `https://github.com/me/acme-web/pull/${number}`
  }
}

function facts(rows: SessionInfo[], prs: HermesBranchPullRequest[], overrides: Partial<Facts> = {}): Facts {
  return {
    branchOf: () => undefined,
    dots: {},
    memo: $prAutoSettled.get(),
    now: NOW,
    prs: Object.fromEntries(prs.map(p => [branchPrKey(REPO, p.branch), p])),
    rows,
    settles: () => true,
    stamps: {},
    triage: $sessionTriage.get(),
    ...overrides
  }
}

const stateOf = (row: SessionInfo, now = NOW) =>
  sessionTriageState($sessionTriage.get()[sessionRowKey(row)], { lastUserMessageAt: row.last_user_message_at }, now)

beforeEach(() => {
  resetSessionTriageForTests()
  resetPrAutoSettleForTests()
  notify.mockReset()
  prList.mockReset().mockResolvedValue({ ghReady: true, prs: [] })
})

afterEach(() => {
  resetSessionTriageForTests()
})

describe('auto-settle on PR merge or close', () => {
  it('does not poll or settle a Cloud row using an old host PR stamp', () => {
    const row = chat('cloud', 'feat/login', { cloud_workspace: true })
    const stamps = { cloud: branchPrKey(REPO, 'feat/login') }
    const branchOf = vi.fn(() => 'feat/login')
    expect(prWatchLookups(facts([row], [], { branchOf, stamps }))).toEqual({})
    expect(applyPrAutoSettle(facts([row], [pr('feat/login', 12, 'merged')], { branchOf, stamps }))).toEqual([])
    expect(branchOf).not.toHaveBeenCalled()
  })

  it('settles an idle inbox chat when its PR merges, with an Undo toast naming the PR', () => {
    const row = chat('a', 'feat/login')

    applyPrAutoSettle(facts([row], [pr('feat/login', 12, 'merged')]))

    expect(stateOf(row)).toBe('settled')
    expect(notify).toHaveBeenCalledWith(
      expect.objectContaining({
        action: expect.objectContaining({ label: 'Undo' }),
        message: 'Settled: PR #12 merged.'
      })
    )
  })

  it('settles when the PR is closed without merging', () => {
    const row = chat('a', 'feat/login')

    applyPrAutoSettle(facts([row], [pr('feat/login', 7, 'closed')]))

    expect(stateOf(row)).toBe('settled')
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: 'Settled: PR #7 closed.' }))
  })

  it('leaves chats with an open PR, no PR, or a trunk branch alone', () => {
    const rows = [chat('a', 'feat/open'), chat('b', 'feat/none'), chat('c', 'main')]

    applyPrAutoSettle(facts(rows, [pr('feat/open', 3, 'open'), pr('main', 4, 'merged')]))

    expect(rows.map(row => stateOf(row))).toEqual([null, null, null])
    expect(notify).not.toHaveBeenCalled()
  })

  it.each(['working', 'stalled', 'background', 'delegating', 'needs-input'])(
    'never settles a chat that is %s, and settles it once it goes idle',
    dot => {
      const row = chat('a', 'feat/login')
      const prs = [pr('feat/login', 12, 'merged')]

      applyPrAutoSettle(facts([row], prs, { dots: { a: dot } }))
      expect(stateOf(row)).toBeNull()
      expect($prAutoSettled.get()).toEqual({})

      applyPrAutoSettle(facts([row], prs, { dots: { a: 'idle' } }))
      expect(stateOf(row)).toBe('settled')
    }
  )

  it('does not touch a chat that is already settled, and never settles it after activity brings it back', () => {
    const row = chat('a', 'feat/login')
    const prs = [pr('feat/login', 12, 'merged')]
    settleSessions([sessionRowKey(row)], NOW - 30_000)
    const before = $sessionTriage.get()

    applyPrAutoSettle(facts([row], prs))

    expect($sessionTriage.get()).toBe(before)
    expect(notify).not.toHaveBeenCalled()

    // A message the person sends releases it; the merged PR is old news then.
    const active = { ...row, last_user_message_at: (NOW + 60_000) / 1000 }
    applyPrAutoSettle(facts([active], prs, { now: NOW + 120_000 }))

    expect(stateOf(active, NOW + 120_000)).toBeNull()
  })

  it('is never settled again for the same PR state after the user unsettles it by hand', () => {
    const row = chat('a', 'feat/login')
    const key = sessionRowKey(row)

    applyPrAutoSettle(facts([row], [pr('feat/login', 12, 'closed')]))
    expect(stateOf(row)).toBe('settled')

    unsettleSessions([key])
    applyPrAutoSettle(facts([row], [pr('feat/login', 12, 'closed')]))
    expect(stateOf(row)).toBeNull()

    // Reopened and merged later: a new state, so it settles again.
    applyPrAutoSettle(facts([row], [pr('feat/login', 12, 'merged')]))
    expect(stateOf(row)).toBe('settled')
  })

  it('stays unsettled after Undo', () => {
    const row = chat('a', 'feat/login')
    const prs = [pr('feat/login', 12, 'merged')]

    applyPrAutoSettle(facts([row], prs))
    expect(undoLastTriage()).toBe(true)
    applyPrAutoSettle(facts([row], prs))

    expect(stateOf(row)).toBeNull()
  })

  it('follows the profile rules: off, kept-with-PR, and unread config all hold the chat', () => {
    const row = chat('a', 'feat/login')
    const prs = [pr('feat/login', 12, 'merged')]
    const rule = (sessions: Record<string, boolean>) => prCloseSettles(parsePrSettleConfig({ sessions }))

    expect(rule({})).toBe(true)
    expect(prCloseSettles(parsePrSettleConfig(null))).toBe(true)
    expect(rule({ settle_on_pr_close: false })).toBe(false)
    expect(rule({ keep_chats_with_pr: true })).toBe(false)
    expect(prCloseSettles(undefined)).toBeUndefined()

    for (const settles of [false, undefined]) {
      applyPrAutoSettle(facts([row], prs, { settles: () => settles }))
      expect(stateOf(row)).toBeNull()
    }

    // Turning the rule back on applies to a PR that closed while it was off.
    applyPrAutoSettle(facts([row], prs, { settles: () => rule({ settle_on_pr_close: true }) }))
    expect(stateOf(row)).toBe('settled')
  })

  it('finds the PR through a stamped key or a renamed worktree branch', () => {
    const stamped = chat('a', 'main')
    const renamed = chat('b', 'hermes/ab12cd34')

    applyPrAutoSettle(
      facts([stamped, renamed], [pr('feat/stamped', 1, 'merged'), pr('feat/renamed', 2, 'merged')], {
        branchOf: row => (row.id === 'b' ? 'feat/renamed' : undefined),
        stamps: { a: branchPrKey(REPO, 'feat/stamped') }
      })
    )

    expect([stateOf(stamped), stateOf(renamed)]).toEqual(['settled', 'settled'])
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({ message: 'Settled 2 chats' }))
  })

  it("finds the PR through the chat's live worktree when the row carries no branch or repo", () => {
    const bare = chat('a', '', { git_branch: null, git_repo_root: null })

    applyPrAutoSettle(
      facts([bare], [pr('feat/live', 3, 'merged')], { branchOf: () => 'feat/live', rootOf: () => REPO })
    )

    expect(stateOf(bare)).toBe('settled')
  })
})

describe('PR watch refresh', () => {
  const OTHER = '/Users/me/code/acme-api'

  it('asks each repo once, with every watched branch of that repo in the one call', async () => {
    const rows = [
      chat('a', 'feat/a'),
      chat('b', 'feat/b'),
      chat('c', 'feat/c'),
      chat('d', 'feat/d', { git_repo_root: OTHER }),
      chat('e', 'feat/e', { archived: true })
    ]
    const lookups = prWatchLookups(facts(rows, []))

    expect(lookups).toEqual({ [OTHER]: ['feat/d'], [REPO]: ['feat/a', 'feat/b', 'feat/c'] })

    // The PR store's own staleness clock reads Date.now().
    vi.useFakeTimers({ now: NOW, toFake: ['Date'] })
    await refreshWatchedPullRequests(lookups, NOW)
    await refreshWatchedPullRequests(lookups, NOW + 30_000)

    expect(prList).toHaveBeenCalledTimes(2)
    expect(prList).toHaveBeenCalledWith(REPO, ['feat/a', 'feat/b', 'feat/c'], [])
    expect(prList).toHaveBeenCalledWith(OTHER, ['feat/d'], [])

    vi.setSystemTime(NOW + PR_WATCH_INTERVAL_MS)
    await refreshWatchedPullRequests(lookups, NOW + PR_WATCH_INTERVAL_MS)
    vi.useRealTimers()

    expect(prList).toHaveBeenCalledTimes(4)
  })

  it('does not watch settled chats, chats whose rule is off, or PRs already closed', () => {
    const settled = chat('a', 'feat/a')
    settleSessions([sessionRowKey(settled)], NOW - 30_000)

    const lookups = prWatchLookups(
      facts([settled, chat('b', 'feat/b'), chat('c', 'feat/c'), chat('d', 'feat/d')], [pr('feat/c', 9, 'merged')], {
        settles: row => row.id !== 'b'
      })
    )

    expect(lookups).toEqual({ [REPO]: ['feat/d'] })
  })
})
