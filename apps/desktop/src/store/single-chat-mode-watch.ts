import { findGroupOfPane } from '@/components/pane-shell/tree/model'
import { $layoutTree } from '@/components/pane-shell/tree/store'
import { $workspaceMode } from '@/components/pane-shell/workspace-scope'

import { TILE_PANE_PREFIX } from './session-focus'
import { closeSessionTile } from './session-states'
import { backgroundChatTiles, setZoneStripModeReader, singleChatMode } from './single-chat-mode'

function workspaceZone() {
  const tree = $layoutTree.get()

  return tree ? findGroupOfPane(tree, 'workspace') : null
}

/**
 * Feed single-chat mode the main zone's own strip choice, and close the hidden chat tabs each time
 * another chat comes to the front of that zone. Runs on a change of the front pane only, so a tile
 * being opened is never closed before it is fronted, and only in the Sessions workspace, so a
 * Bot-workspace swap never closes its stored tiles. A busy chat keeps streaming; ⌘⇧T reopens it.
 */
export function watchSingleChatMode(): () => void {
  const releaseReader = setZoneStripModeReader(() => workspaceZone()?.tabStrip)
  let front: null | string = null
  let mode = $workspaceMode.get()

  const unsubscribe = $layoutTree.subscribe(() => {
    const zone = workspaceZone()
    const modeChanged = $workspaceMode.get() !== mode

    mode = $workspaceMode.get()

    if (!zone || zone.active === front) {
      return
    }

    front = zone.active

    if (modeChanged || mode !== 'sessions' || !singleChatMode()) {
      return
    }

    const stale = backgroundChatTiles(zone, TILE_PANE_PREFIX)

    if (stale.length) {
      // Out of the subscriber: closing a tile rewrites the tree this callback is reading.
      queueMicrotask(() => stale.forEach(closeSessionTile))
    }
  })

  return () => {
    unsubscribe()
    releaseReader()
  }
}
