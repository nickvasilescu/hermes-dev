// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/hermes'
import type * as TranscriptModule from '@/lib/session-transcript-text'
import { $freshDraftKey } from '@/store/composer'

import { chatFolderFor, continueWithAgent, handoffFallback, handoffTranscript } from './continue-with-agent'

const mocks = vi.hoisted(() => ({
  desktopGitRoot: vi.fn(),
  loadTranscriptTurns: vi.fn(),
  notifyError: vi.fn(),
  requestOneShot: vi.fn(),
  requestStartDraftSession: vi.fn(),
  requestStartWorkSession: vi.fn(),
  restoreChatWorktree: vi.fn()
}))

vi.mock('@/lib/oneshot', () => ({ requestOneShot: mocks.requestOneShot }))
vi.mock('@/lib/desktop-fs', () => ({ desktopGitRoot: mocks.desktopGitRoot }))
vi.mock('@/store/chat-worktree-restore', () => ({
  isLocalRow: () => true,
  restoreChatWorktree: mocks.restoreChatWorktree
}))
vi.mock('@/lib/session-transcript-text', async importOriginal => ({
  ...(await importOriginal<typeof TranscriptModule>()),
  loadTranscriptTurns: mocks.loadTranscriptTurns
}))
vi.mock('@/store/projects', () => ({
  requestStartDraftSession: mocks.requestStartDraftSession,
  requestStartWorkSession: mocks.requestStartWorkSession
}))
vi.mock('@/store/notifications', () => ({
  dismissNotification: vi.fn(),
  notify: vi.fn(() => 'toast'),
  notifyError: mocks.notifyError
}))

const TURNS = [
  { role: 'user' as const, text: 'Add dark mode to the settings page' },
  { role: 'assistant' as const, text: 'Added the toggle in settings.tsx; tests pass.' }
]

const row = (extra: Partial<SessionInfo> = {}) =>
  ({
    cwd: '/Users/me/code/acme-web/.worktrees/hermes-1a2b',
    id: 'chat-1',
    message_count: 2,
    profile: 'default',
    title: 'Dark mode',
    ...extra
  }) as SessionInfo

const target = { connectionId: 'local', profile: 'reviewer' }

beforeEach(() => {
  $freshDraftKey.set('__new__:before')
  mocks.loadTranscriptTurns.mockResolvedValue(TURNS)
  mocks.requestOneShot.mockResolvedValue('- Goal: dark mode\n- Next: review settings.tsx')
})

afterEach(() => vi.clearAllMocks())

describe('continueWithAgent', () => {
  it('opens a chat with the chosen agent in the same folder, the brief in its composer', async () => {
    await continueWithAgent({ fromAgent: 'Hermes', row: row(), settle: vi.fn(), target, targetLabel: 'Reviewer' })

    expect(mocks.requestOneShot).toHaveBeenCalledWith(expect.objectContaining({ sessionId: null }))
    expect(mocks.requestStartWorkSession).toHaveBeenCalledWith(
      '/Users/me/code/acme-web/.worktrees/hermes-1a2b',
      'Continuing a chat from Hermes: “Dark mode”.\n\n- Goal: dark mode\n- Next: review settings.tsx',
      { owner: target }
    )
  })

  it('settles the original only once the new chat is on screen', async () => {
    const settle = vi.fn()

    await continueWithAgent({ fromAgent: 'Hermes', row: row(), settle, target, targetLabel: 'Reviewer' })
    expect(settle).not.toHaveBeenCalled()

    $freshDraftKey.set('__new__:after')
    $freshDraftKey.set('__new__:later')

    expect(settle).toHaveBeenCalledTimes(1)
    expect(settle).toHaveBeenCalledWith(expect.objectContaining({ id: 'chat-1' }))
  })

  it('starts from the ask and the latest reply when no brief can be written', async () => {
    mocks.requestOneShot.mockRejectedValue(new Error('no side model'))

    await continueWithAgent({ fromAgent: 'Hermes', row: row(), settle: vi.fn(), target, targetLabel: 'Reviewer' })

    expect(mocks.notifyError).toHaveBeenCalled()
    expect(mocks.requestStartWorkSession.mock.calls[0][1]).toContain('Add dark mode to the settings page')
    expect(mocks.requestStartWorkSession.mock.calls[0][1]).toContain('Added the toggle in settings.tsx')
  })

  it('opens nothing and settles nothing when the chat cannot be read', async () => {
    const settle = vi.fn()
    mocks.loadTranscriptTurns.mockRejectedValue(new Error('not found'))

    await continueWithAgent({ fromAgent: 'Hermes', row: row(), settle, target, targetLabel: 'Reviewer' })
    $freshDraftKey.set('__new__:unrelated')

    expect(mocks.requestStartWorkSession).not.toHaveBeenCalled()
    expect(mocks.requestStartDraftSession).not.toHaveBeenCalled()
    expect(settle).not.toHaveBeenCalled()
  })

  it('a chat with no folder continues with no folder', async () => {
    await continueWithAgent({
      fromAgent: 'Hermes',
      row: row({ cwd: '' }),
      settle: vi.fn(),
      target,
      targetLabel: 'Reviewer'
    })

    expect(mocks.requestStartDraftSession).toHaveBeenCalledWith(null, target, expect.stringContaining('dark mode'))
    expect(mocks.requestStartWorkSession).not.toHaveBeenCalled()
  })
})

describe('chatFolderFor', () => {
  const TREE = '/Users/me/code/acme-web/.worktrees/hermes-1a2b3c4d'

  it('keeps a worktree that is there, or that was put back', async () => {
    mocks.restoreChatWorktree.mockResolvedValue('present')
    expect(await chatFolderFor(row({ cwd: TREE }))).toBe(TREE)

    mocks.restoreChatWorktree.mockResolvedValue('restored')
    expect(await chatFolderFor(row({ cwd: TREE }))).toBe(TREE)
  })

  it("works in the repo when the chat's worktree is gone for good", async () => {
    mocks.restoreChatWorktree.mockResolvedValue('no-branch')
    mocks.desktopGitRoot.mockResolvedValue(null)

    expect(await chatFolderFor(row({ cwd: TREE }))).toBe('/Users/me/code/acme-web')
  })

  it('a gone tree whose git root is the repo above it is still gone', async () => {
    mocks.restoreChatWorktree.mockResolvedValue('skipped')
    mocks.desktopGitRoot.mockResolvedValue('/Users/me/code/acme-web')

    expect(await chatFolderFor(row({ cwd: TREE }))).toBe('/Users/me/code/acme-web')
  })

  it('keeps a tree git still sees when there was no branch to put back', async () => {
    mocks.restoreChatWorktree.mockResolvedValue('skipped')
    mocks.desktopGitRoot.mockResolvedValue(TREE)

    expect(await chatFolderFor(row({ cwd: TREE }))).toBe(TREE)
  })

  it('leaves any other folder alone', async () => {
    expect(await chatFolderFor(row({ cwd: '/Users/me/code/acme-web' }))).toBe('/Users/me/code/acme-web')
    expect(mocks.restoreChatWorktree).not.toHaveBeenCalled()
  })
})

describe('handoff text', () => {
  it('keeps a long chat within budget, with its opening ask and its latest turns', () => {
    const turns = [
      { role: 'user' as const, text: 'THE ASK' },
      ...Array.from({ length: 200 }, (_, index) => ({
        role: index % 2 ? ('user' as const) : ('assistant' as const),
        text: `turn ${index} ${'x'.repeat(400)}`
      })),
      { role: 'assistant' as const, text: 'THE LATEST REPLY' }
    ]

    const transcript = handoffTranscript(turns, 10_000)

    expect(transcript.length).toBeLessThanOrEqual(10_000)
    expect(transcript).toContain('THE ASK')
    expect(transcript).toContain('THE LATEST REPLY')
  })

  it('a fallback names the ask and the latest reply', () => {
    expect(handoffFallback(TURNS)).toBe(
      'The ask:\n\nAdd dark mode to the settings page\n\nLatest reply:\n\nAdded the toggle in settings.tsx; tests pass.'
    )
  })
})
