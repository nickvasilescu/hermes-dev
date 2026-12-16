import type { CompareWorkspace } from '@/store/new-chat-worktree-cloud'

export interface SessionCreateOverrides {
  compareWorkspace?: CompareWorkspace
  /** Renderer-only handoff, fired at the stored-id assignment before navigation. */
  onComposerScopeAssigned?: (scope: string) => void
  /** Opts in to keeping the chat when the user leaves its view mid-create: it is published off
   *  screen (row, runtime binding, owner; never the view) and this names its stored id. Without
   *  it, such a chat is closed and the create returns null. */
  onBackgrounded?: (stored: string) => void
}

export type CreateBackendSessionForSend = (
  preview?: string | null,
  createOverrides?: SessionCreateOverrides
) => Promise<string | null>
