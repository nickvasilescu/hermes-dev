import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import type { SessionInfo } from '@/hermes'
import { hermesTreeOf } from '@/lib/worktree-paths'
import { $pullRequestsByBranch } from '@/store/pull-requests'
import { $selectedStoredSessionId } from '@/store/session'
import { $sessionDotStateById } from '@/store/session-dot-state'
import { $sessionTiles } from '@/store/session-states'

/**
 * Settled chats whose worktree branch merged give the worktree back (settled-worktree-cleanup.ts).
 * Re-run when what the cleanup refuses on can change: the settled list, a run starting or ending, a
 * PR refresh, and which chat is open.
 */
export function useSettledWorktreeCleanup(settled: readonly SessionInfo[], all: readonly SessionInfo[]): void {
  const prs = useStore($pullRequestsByBranch)
  const dots = useStore($sessionDotStateById)
  const selected = useStore($selectedStoredSessionId)
  const tiles = useStore($sessionTiles)

  useEffect(() => {
    if (settled.some(row => hermesTreeOf(row.cwd))) {
      // Lazy: the cleanup pulls in the project and ship stores, which most sidebars never need.
      void import('@/store/settled-worktree-cleanup').then(cleanup => cleanup.sweepSettledWorktrees(settled, all))
    }
  }, [all, dots, prs, selected, settled, tiles])
}
