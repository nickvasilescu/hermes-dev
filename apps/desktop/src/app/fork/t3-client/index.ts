// Legal comments are stripped from minified renderer chunks. Ship the license as a Vite asset.
import './upstream/LICENSE.txt?url&no-inline'

import type { T3ThreadSummary } from './shapes'
import { CHECKPOINT_DIFF_TRUNCATED_MARKER, turnDiffSections } from './upstream/checkpoint.generated'
import { orderDiffFilesForReview } from './upstream/diffFileOrder.generated'
import { liveThoughtLine, sliceThoughtPreviewSource } from './upstream/progress.generated'
import {
  backgroundWorkNeedsUserAction,
  ORCHESTRATION_PROTOCOL_VERSION,
  requestOf,
  resolveThreadListStatus,
  RUN_STATUSES,
  RUNTIME_REQUEST_KINDS,
  shellRuntime,
  type ThreadListStatus,
  threadRuntimeIsActive
} from './upstream/status.generated'

export type { T3ThreadSummary } from './shapes'
export { DiffStatLabel as T3DiffStatLabel } from './upstream/DiffStatLabel.generated'

export function isT3ProtocolCompatible(version: unknown): boolean {
  return version === ORCHESTRATION_PROTOCOL_VERSION
}

/** Pass only user-visible progress; this is formatting, not redaction. Render as text. */
export function t3ProgressPreview(markdown: string): string {
  return liveThoughtLine(sliceThoughtPreviewSource(markdown))
}

function displayRuntime(thread: T3ThreadSummary) {
  // A minimal idle summary has no run. MCP can also flatten native activity into status without a run ID.
  const noRun = thread.status === 'idle' && thread.latestRunId === undefined
  const runtime = shellRuntime(noRun ? { ...thread, latestRunId: null } : thread)
  return runtime ?? (threadRuntimeIsActive(thread) ? thread : null)
}

/** A display hint, never permission to act, a run outcome or an Inbox filing decision. */
export function t3ThreadStatus(thread: T3ThreadSummary): ThreadListStatus | 'unsupported' {
  if (thread.status !== 'idle' && !RUN_STATUSES.some(status => status === thread.status)) {
    return 'unsupported'
  }
  // Upstream requestOf assumes a decoded shell and treats other kinds as approval.
  const request = thread.pendingRuntimeRequest
  if (request != null && !RUNTIME_REQUEST_KINDS.some(kind => kind === request.kind)) {
    return 'unsupported'
  }
  const prompt = requestOf(thread)
  // MCP list and detail carry different coarse hints; neither can identify an approval by itself.
  const pending = request === undefined && (thread.waitingForInput === true || (thread.pendingRequestCount ?? 0) > 0)
  return resolveThreadListStatus({
    ...thread,
    runtime: displayRuntime(thread),
    hasPendingApprovals: prompt === 'approval' || thread.hasPendingApprovals === true,
    hasPendingUserInput:
      prompt === 'user_input' ||
      (thread.hasPendingUserInput ?? pending) ||
      backgroundWorkNeedsUserAction(thread.pendingBackgroundTasks ?? [])
  })
}

export function t3TurnDiffSections(turn: Parameters<typeof turnDiffSections>[0], rootName: string) {
  return turnDiffSections(turn, rootName).map(section => ({
    ...section,
    truncated: section.diff.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER)
  }))
}

export interface T3ReviewFile {
  readonly path: string
  readonly additionLines?: readonly string[]
  readonly deletionLines?: readonly string[]
}

/** Accept metadata-only file stats as well as parsed files, retaining each caller's object identity. */
export function orderT3ReviewFiles<T extends T3ReviewFile>(files: readonly T[]): readonly T[] {
  const entries = files.map(file => ({
    file,
    additionLines: file.additionLines ?? [],
    deletionLines: file.deletionLines ?? []
  }))
  return orderDiffFilesForReview(entries, entry => entry.file.path).map(entry => entry.file)
}
