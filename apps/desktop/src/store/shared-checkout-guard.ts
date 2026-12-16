import { getApiRequestConnection } from '@/api/client'
import type { HermesGitWorktree } from '@/global'
import { sessionTitle } from '@/lib/chat-runtime'
import { desktopGit, desktopGitFor, type GitOwnerRoute } from '@/lib/desktop-git'
import { insideFolder, insideLinkedWorktree } from '@/lib/worktree-paths'
import type { SessionInfo } from '@/types/hermes'

import { $sessions } from './session'
import { $sessionDotStateById, type SessionDotState } from './session-dot-state'

/**
 * After T3's shared-checkout guard: chats that share a checkout share its branch, so the branch
 * can't be switched while one of them is still working there (its next edit would land on the
 * other branch). Chats in their own worktree are separate checkouts and never block.
 */
const BUSY: ReadonlySet<SessionDotState> = new Set(['background', 'delegating', 'needs-input', 'stalled', 'working'])

function inCheckout(cwd: string, checkout: string, worktrees: readonly HermesGitWorktree[]): boolean {
  return insideFolder(cwd, checkout) && !insideLinkedWorktree(cwd, worktrees)
}

/** The chats on `connectionId` still running in the checkout at `checkout`. */
export function runningChatsInCheckout(
  checkout: string,
  rows: readonly SessionInfo[],
  dots: Readonly<Record<string, SessionDotState>>,
  worktrees: readonly HermesGitWorktree[],
  connectionId: string
): SessionInfo[] {
  return rows.filter(
    row =>
      (row.connection_id || 'local') === connectionId &&
      BUSY.has(dots[row.id] ?? 'idle') &&
      Boolean(row.cwd) &&
      inCheckout(row.cwd ?? '', checkout, worktrees)
  )
}

export function checkoutBusyMessage(running: readonly SessionInfo[]): string {
  const first = `"${sessionTitle(running[0])}"`
  const who = running.length === 1 ? `${first} is` : `${first} and ${running.length - 1} more are`

  return `Can't switch branches: ${who} still running in this checkout. Wait for it to finish, or start the work in a new worktree.`
}

/** Throws (with the reason) when a chat is still running in `checkout`. Asks git for the worktree
 *  list only when a running chat sits in the folder, so an idle switch costs nothing extra. */
export async function assertCheckoutIdle(checkout: string, owner?: GitOwnerRoute): Promise<void> {
  const connectionId = owner?.connectionId ?? getApiRequestConnection() ?? 'local'
  let worktrees: HermesGitWorktree[] = []
  const running = () =>
    runningChatsInCheckout(checkout, $sessions.get(), $sessionDotStateById.get(), worktrees, connectionId)

  if (running().length === 0) {
    return
  }

  const git = owner ? desktopGitFor(owner) : desktopGit()
  worktrees = (await git?.worktreeList(checkout).catch(() => [])) ?? []
  const busy = running()

  if (busy.length > 0) {
    throw new Error(checkoutBusyMessage(busy))
  }
}
