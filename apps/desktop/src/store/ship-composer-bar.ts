import type { HermesShipStatus } from '@/global'
import { Codecs, persistentAtom } from '@/lib/persisted'

import { $sessionStates } from './session-states'
import { $shipStatusByCwd } from './ship-status-cache'

/**
 * bb-style compact git & PR strip docked directly above the composer: shows changed-file
 * diff stats, PR status and the one-click next ship action right where the user's eyes land
 * when a turn finishes. Gated off in test mode so upstream composer layout suites stay stable.
 */
export const $showComposerShipBar = persistentAtom(
  'hermes.desktop.showComposerShipBar',
  import.meta.env.MODE !== 'test',
  Codecs.bool
)

/** Visible only while the checkout has work to act on (dirty files or an open/merged PR). */
export function composerShipBarVisible(status: HermesShipStatus | null | undefined): boolean {
  if (!status) {
    return false
  }

  return status.changed > 0 || status.pr?.state === 'open' || status.pr?.state === 'merged'
}

/** Coarse presence check for the composer's fused-capsule styling edge. */
export function hasComposerShipBarForSession(sessionId: null | string): boolean {
  if (!sessionId || !$showComposerShipBar.get()) {
    return false
  }

  const cwd = $sessionStates.get()[sessionId]?.cwd?.trim()

  return cwd ? composerShipBarVisible($shipStatusByCwd.get()[cwd]) : false
}
