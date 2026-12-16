import { describe, expect, it } from 'vitest'

import type { RUN_STATUSES, RUNTIME_REQUEST_KINDS, ThreadListStatus } from './upstream/status.generated'

import {
  isT3ProtocolCompatible,
  orderT3ReviewFiles,
  t3ProgressPreview,
  t3ThreadStatus,
  t3TurnDiffSections
} from './index'

describe('T3 thread display', () => {
  it('keeps requests visible over transport trouble, and only marks work as reconnecting', () => {
    const thread = { status: 'running', connectionPhase: 'reconnecting' } as const
    expect(t3ThreadStatus(thread)).toBe('reconnecting')
    expect(t3ThreadStatus({ ...thread, status: 'completed' })).toBe('ready')
    expect(t3ThreadStatus({ ...thread, waitingForInput: true })).toBe('input')
    expect(t3ThreadStatus({ ...thread, waitingForInput: true, hasPendingApprovals: true })).toBe('approval')
  })

  it('does not label unknown server states ready or accept an unnegotiated protocol', () => {
    expect(t3ThreadStatus({ status: 'future-status' })).toBe('unsupported')
    expect(isT3ProtocolCompatible(2)).toBe(true)
    for (const version of [undefined, null, 1, '2', 3]) {
      expect(isT3ProtocolCompatible(version)).toBe(false)
    }
  })

  it('keeps a flattened server activity visible even without a run, and never infers approval from a count', () => {
    expect(t3ThreadStatus({ status: 'running', latestRunId: null })).toBe('working')
    expect(t3ThreadStatus({ status: 'running', pendingRequestCount: 1 })).toBe('input')
    expect(t3ThreadStatus({ status: 'running', pendingRequestCount: 1, hasPendingApprovals: true })).toBe('approval')
  })

  it('uses the V2 shell request kind ahead of coarse hints without guessing at new request kinds', () => {
    const badge = (kind: string) =>
      t3ThreadStatus({ status: 'running', pendingRuntimeRequest: { kind }, waitingForInput: true })
    const display: Record<(typeof RUNTIME_REQUEST_KINDS)[number], ThreadListStatus> = {
      command: 'approval',
      'file-read': 'approval',
      'file-change': 'approval',
      'mcp-elicitation': 'approval',
      permission: 'approval',
      dynamic_tool_call: 'approval',
      user_input: 'input',
      auth_refresh: 'working'
    }
    for (const [kind, expected] of Object.entries(display)) {
      expect(badge(kind)).toBe(expected)
    }
    expect(badge('future-request')).toBe('unsupported')
  })

  it('covers every run status in the pinned contract, including non-success terminal states', () => {
    const display: Record<(typeof RUN_STATUSES)[number], ThreadListStatus> = {
      preparing: 'preparing',
      queued: 'working',
      starting: 'working',
      running: 'working',
      waiting: 'working',
      completed: 'ready',
      interrupted: 'ready',
      failed: 'failed',
      cancelled: 'ready',
      rolled_back: 'ready'
    }
    for (const [status, expected] of Object.entries(display)) {
      expect(t3ThreadStatus({ status })).toBe(expected)
    }
  })

  it('distinguishes idle without a run, checkpoint waits, blocked work and background holds', () => {
    expect(t3ThreadStatus({ status: 'idle' })).toBe('ready')
    expect(t3ThreadStatus({ status: 'idle', latestRunId: null })).toBe('ready')
    expect(t3ThreadStatus({ status: 'idle', latestRunId: 'run-1' })).toBe('waiting')
    expect(t3ThreadStatus({ status: 'idle', activityRunStatus: 'running' })).toBe('working')
    expect(t3ThreadStatus({ status: 'waiting' })).toBe('working')
    expect(t3ThreadStatus({ status: 'running', blockedOnThreadWait: true })).toBe('waiting')
    const task = { kind: 'command' } as const
    expect(t3ThreadStatus({ status: 'completed', pendingBackgroundTasks: [task] })).toBe('ready')
    const pendingBackgroundTasks = [{ ...task, awaited: true }]
    expect(t3ThreadStatus({ status: 'completed', pendingBackgroundTasks })).toBe('waiting')
    expect(t3ThreadStatus({ status: 'failed', lastErrorClass: 'usage_limit', pendingBackgroundTasks })).toBe('limited')
    const needsUserAction = { ...task, needsUserAction: true }
    expect(t3ThreadStatus({ status: 'idle', pendingBackgroundTasks: [needsUserAction] })).toBe('input')
  })

  it('compacts visible progress to the T3 heading or first sentence without breaking paths or links', () => {
    expect(t3ProgressPreview('**Checking `src`**\nDetails below.')).toBe('Checking src')
    expect(t3ProgressPreview('Checking `src/**`. Details below.')).toBe('Checking src/**.')
    expect(t3ProgressPreview('1. See [changes](https://example.org/a(b)). More to come.')).toBe('See changes.')
    expect(t3ProgressPreview('已完成。继续。')).toBe('已完成。')
    const prefix = 'a'.repeat(8191)
    expect(t3ProgressPreview(`${prefix}🌱more`)).toBe(prefix)
  })
})

describe('T3 review', () => {
  it('retains per-repository patch boundaries and flags a cut-off patch even before another section', () => {
    const repo = { name: 'Library', repositoryPath: '/project/lib', relativePath: 'lib', diff: 'library patch' }
    const diff = 'root patch\n\n[truncated]'
    const sections = t3TurnDiffSections({ diff, repositories: [repo] }, 'Project')
    expect(sections).toEqual([
      { key: '.', name: 'Project', repositoryPath: null, relativePath: '', diff, truncated: true },
      { ...repo, key: repo.repositoryPath, truncated: false }
    ])
    expect(t3TurnDiffSections({ diff: ' ', repositories: [repo] }, 'Project')).toEqual(sections.slice(1))
    expect(t3TurnDiffSections({ diff: '' }, 'Project')).toEqual([])
  })

  it('orders dependencies before consumers, then tests and generated files, without dropping same-path changes', () => {
    const lock = { path: 'pnpm-lock.yaml' }
    const test = { path: 'a.test.ts' }
    const ui = { path: 'a.ts', additionLines: ["import './z'"] }
    const removed = { path: 'z.ts', deletions: 1 }
    const added = { path: 'z.ts', additions: 1 }
    const input = Object.freeze([lock, test, ui, removed, added])
    const files = orderT3ReviewFiles(input)
    expect(files).toEqual([removed, added, ui, test, lock])
    expect(files[0]).toBe(removed)
  })
})
