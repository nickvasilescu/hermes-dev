// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/types/hermes'

const notify = vi.fn()

vi.mock('@/store/notifications', () => ({
  dismissNotification: vi.fn(),
  notify: (input: unknown) => notify(input),
  notifyError: vi.fn()
}))
vi.mock('@/lib/desktop-git', () => ({
  desktopGit: () => ({ review: { prList: vi.fn().mockResolvedValue({ ghReady: true, prs: [] }) } }),
  desktopGitFor: () => null
}))

const { sessionRowKey } = await import('./simplified-session-identity')
const { $prSettleConfigs, prSettleScopeKey } = await import('@/store/pr-settle-config')
const { $pullRequestsByBranch, branchPrKey } = await import('@/store/pull-requests')
const { $sessionTriage, resetSessionTriageForTests } = await import('@/store/session-triage')
const { resetPrAutoSettleForTests } = await import('@/store/pr-auto-settle')
const { configureChatAutoSettleForTests, resetChatAutoSettleForTests, setChatAutoSettle } =
  await import('@/store/chat-auto-settle')
const { usePrAutoSettle } = await import('./use-pr-auto-settle')

const REPO = '/Users/me/code/acme-web'

const row = {
  cwd: REPO,
  git_branch: 'feat/login',
  git_repo_root: REPO,
  id: 'chat-1',
  last_active: Date.now() / 1000 - 600,
  profile: 'default',
  source: 'desktop',
  started_at: Date.now() / 1000 - 3600,
  title: 'Fix login'
} as SessionInfo

beforeEach(() => {
  resetSessionTriageForTests()
  resetPrAutoSettleForTests()
  resetChatAutoSettleForTests()
  $pullRequestsByBranch.set({})
  $prSettleConfigs.set({
    [prSettleScopeKey({ connectionId: '', profile: 'default' })]: { keepChatsWithPr: false, settleOnPrClose: true }
  })
  notify.mockReset()
})

describe('usePrAutoSettle', () => {
  it('settles the chat when a PR refresh reports its PR merged', () => {
    const rows = [row]
    renderHook(() => usePrAutoSettle(rows))

    expect($sessionTriage.get()[sessionRowKey(row)]).toBeUndefined()

    act(() => {
      $pullRequestsByBranch.set({
        [branchPrKey(REPO, 'feat/login')]: {
          branch: 'feat/login',
          draft: false,
          number: 12,
          state: 'merged',
          title: 'Fix login',
          url: ''
        }
      })
    })

    expect($sessionTriage.get()[sessionRowKey(row)]?.settledAt).toBeTypeOf('number')
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ message: 'Settled: PR #12 merged.' }))
  })

  it('holds the chat while the profile keeps chats with a PR', () => {
    $prSettleConfigs.set({
      [prSettleScopeKey({ connectionId: '', profile: 'default' })]: { keepChatsWithPr: true, settleOnPrClose: true }
    })
    $pullRequestsByBranch.set({
      [branchPrKey(REPO, 'feat/login')]: {
        branch: 'feat/login',
        draft: false,
        number: 12,
        state: 'closed',
        title: 'Fix login',
        url: ''
      }
    })

    const rows = [row]
    renderHook(() => usePrAutoSettle(rows))

    expect($sessionTriage.get()[sessionRowKey(row)]).toBeUndefined()
  })

  const merged = {
    [branchPrKey(REPO, 'feat/login')]: {
      branch: 'feat/login',
      draft: false,
      number: 12,
      state: 'merged' as const,
      title: 'Fix login',
      url: ''
    }
  }

  it('settles only the Local chat when an unfocused Cloud chat shares its folder and branch', () => {
    const cloud = { ...row, cloud_workspace: true, id: 'cloud' }
    const rows = [cloud, row]
    renderHook(() => usePrAutoSettle(rows))
    act(() => $pullRequestsByBranch.set(merged))

    expect($sessionTriage.get()[sessionRowKey(cloud)]).toBeUndefined()
    expect($sessionTriage.get()[sessionRowKey(row)]?.settledAt).toBeTypeOf('number')
  })

  it('leaves a chat set to Auto-settle ▸ Never where it is', () => {
    const rows = [{ ...row, auto_settle: 'never' as const }]
    renderHook(() => usePrAutoSettle(rows))

    act(() => $pullRequestsByBranch.set(merged))

    expect($sessionTriage.get()[sessionRowKey(row)]).toBeUndefined()
  })

  it('honors a Never kept on this machine when the backend has no field for it', async () => {
    const rows = [row]
    renderHook(() => usePrAutoSettle(rows))

    await act(() => setChatAutoSettle(row, 'never'))
    act(() => $pullRequestsByBranch.set(merged))

    expect($sessionTriage.get()[sessionRowKey(row)]).toBeUndefined()
  })

  it('acts on a Never set in this window before the rows report it, and settles once it is back', async () => {
    configureChatAutoSettleForTests({ remoteWrite: () => Promise.resolve() })
    const rows = [{ ...row, auto_settle: null }]
    renderHook(() => usePrAutoSettle(rows))

    await act(() => setChatAutoSettle(rows[0], 'never'))
    act(() => $pullRequestsByBranch.set(merged))
    expect($sessionTriage.get()[sessionRowKey(row)]).toBeUndefined()

    await act(() => setChatAutoSettle(rows[0], null))
    expect($sessionTriage.get()[sessionRowKey(row)]?.settledAt).toBeTypeOf('number')
  })
})
