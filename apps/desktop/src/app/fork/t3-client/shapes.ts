// Only the fields read by the pinned selectors. No Effect types or provider/session data.
import type { EnvironmentConnectionPhase, PendingSubagentRequest } from './upstream/status.generated'

export interface PendingBackgroundWorkTask {
  readonly kind: 'subagent' | 'command' | 'monitor' | 'background_task'
  readonly awaited?: boolean
  readonly needsUserAction?: boolean
}

export interface ThreadRuntimeSummary {
  readonly status: string
  readonly lastErrorClass?: string | null
}

export interface EnvironmentThreadShell {
  readonly runtime: ThreadRuntimeSummary | null
  readonly connectionPhase?: EnvironmentConnectionPhase
  readonly hasPendingApprovals: boolean
  readonly hasPendingUserInput: boolean
  readonly pendingSubagentRequest?: PendingSubagentRequest | null
  readonly pendingGuestMessageCount?: number
  readonly pendingBackgroundTasks?: readonly PendingBackgroundWorkTask[]
  readonly blockedOnThreadWait?: boolean
  readonly remoteWorking?: boolean
}

export interface T3ThreadSummary extends Partial<Omit<EnvironmentThreadShell, 'runtime'>>, ThreadRuntimeSummary {
  readonly latestRunId?: string | null
  readonly activityRunStatus?: 'preparing' | 'starting' | 'running' | 'waiting' | null
  readonly pendingRuntimeRequest?: { readonly kind: string } | null
  readonly waitingForInput?: boolean
  readonly pendingRequestCount?: number
}

export interface ThreadTurnRepositoryDiff {
  readonly name: string
  readonly repositoryPath: string
  readonly relativePath: string
  readonly diff: string
}
