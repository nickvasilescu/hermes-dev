import { useSyncExternalStore } from 'react'

import { $clarifyRequests } from '@/store/clarify'
import { $composerActionsBySession } from '@/store/composer-actions'
import { $statusItemsBySession } from '@/store/composer-status'
import { $durableStatusItemsByStoredSession } from '@/store/composer-status-durable'
import { $previewStatusBySession } from '@/store/preview-status'
import { $approvalRequests } from '@/store/prompts'
import { $sessionControlBySession } from '@/store/session-control'
import { $sessionStates } from '@/store/session-states'
import { $sessionSubagentSummaryById } from '@/store/session-subagent-summary'
import { $showComposerShipBar, hasComposerShipBarForSession } from '@/store/ship-composer-bar'
import { $shipStatusByCwd } from '@/store/ship-status-cache'
import { $retainedTodosBySession } from '@/store/todos'

/** Structural view of the per-session feeds — they hold different item
 *  types, and all this hook needs from each is "does this key have rows". */
interface PresenceFeed {
  get(): Record<string, undefined | unknown[]>
  listen(listener: () => void): () => void
}

const FEEDS: PresenceFeed[] = [
  $statusItemsBySession,
  $durableStatusItemsByStoredSession,
  $composerActionsBySession,
  $previewStatusBySession
]

const subscribe = (onChange: () => void) => {
  const offs = [
    ...FEEDS.map(feed => feed.listen(onChange)),
    $approvalRequests.listen(onChange),
    $clarifyRequests.listen(onChange),
    $sessionControlBySession.listen(onChange),
    $sessionStates.listen(onChange),
    $sessionSubagentSummaryById.listen(onChange),
    $shipStatusByCwd.listen(onChange),
    $showComposerShipBar.listen(onChange),
    $retainedTodosBySession.listen(onChange)
  ]

  return () => {
    for (const off of offs) {
      off()
    }
  }
}

/**
 * Whether a session has any status items, micro actions, previews, or
 * structured session controls (goal, loop, heartbeat), as a coarse *edge*:
 * the boolean only flips when the stack appears/disappears.
 * ChatBar uses it to toggle a styling data-attr — subscribing to the whole
 * `$statusItemsBySession` (a `computed` that rebuilds the entire map) /
 * `$previewStatusBySession` maps re-rendered the ~1.4k ChatBar on every
 * per-item mutation (a subagent tick, a 5s background poll) and on churn in
 * OTHER sessions. The boolean snapshot bails out of all of that, re-rendering
 * only on the actual show/hide transition.
 */
export function useSessionStatusPresence(
  sessionId: string | null,
  busy = false,
  durableSessionId: null | string = null
): boolean {
  return useSyncExternalStore(subscribe, () => {
    if (sessionId && FEEDS.some(feed => (feed.get()[sessionId]?.length ?? 0) > 0)) {
      return true
    }

    // The durable stored-id projection paints the tray before the runtime
    // rebinds; presence must agree with it or the styling edge flickers one
    // frame behind the stack.
    if (durableSessionId) {
      if (($durableStatusItemsByStoredSession.get()[durableSessionId]?.length ?? 0) > 0) {
        return true
      }

      if (($sessionSubagentSummaryById.get()[durableSessionId]?.activeCount ?? 0) > 0) {
        return true
      }
    }

    if (!sessionId) {
      return false
    }

    if (hasComposerShipBarForSession(sessionId)) {
      return true
    }

    if (Boolean($clarifyRequests.get()[sessionId]?.questions.length) || Boolean($approvalRequests.get()[sessionId])) {
      return true
    }

    if (!busy && ($retainedTodosBySession.get()[sessionId]?.length ?? 0) > 0) {
      return true
    }

    const control = $sessionControlBySession.get()[sessionId]

    return Boolean(
      control?.error ||
      (control?.snapshot &&
        (control.snapshot.goal !== null || control.snapshot.loop !== null || control.snapshot.heartbeat !== null))
    )
  })
}
