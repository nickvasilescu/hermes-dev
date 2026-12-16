import { useEffect } from 'react'

import { refreshRepoStatus, repoStatusForCwd } from '@/store/coding-status'
import { $focusedReviewCwd, revealReview } from '@/store/review'
import { $sessionDotStateById } from '@/store/session-dot-state'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { nudgeShipPrCard, refreshShipStatus, shipStatusFor } from '@/store/ship'
import { $openPanelsOnTurnEnd, holdTurnEndWatcher, watchTurnEnd } from '@/store/turn-end-panels'
import { $workspaceChangeTick } from '@/store/workspace-events'

function startWatcher(): () => void {
  return watchTurnEnd({
    dots: $sessionDotStateById,
    enabled: $openPanelsOnTurnEnd,
    focusedCwd: $focusedReviewCwd,
    focusedSessionId: $focusedStoredSessionId,
    openPrCard: nudgeShipPrCard,
    openReview: cwd => revealReview(cwd),
    pr: cwd => {
      const pr = shipStatusFor(cwd).get()?.pr

      return pr ? { checks: pr.checks.state, draft: pr.draft, number: pr.number, state: pr.state } : null
    },
    refresh: cwd => Promise.all([refreshRepoStatus(cwd), refreshShipStatus(cwd, true)]),
    repo: cwd => {
      const status = repoStatusForCwd(cwd).get()

      return status ? { changed: status.changed, lines: status.added + status.removed } : null
    },
    tick: $workspaceChangeTick
  })
}

/** Opens the review pane / PR card when the focused chat's turn finishes (opt-in, store/turn-end-panels.ts). */
export function useTurnEndPanels(): void {
  useEffect(() => holdTurnEndWatcher(startWatcher), [])
}
