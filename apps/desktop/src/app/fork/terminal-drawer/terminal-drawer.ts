// Fork-only (FORK.md): T3 Code's terminal drawer. In the redesign on a wide window the terminal lives
// in its own zone under the chat, beside the right panel rather than inside it, and the chat bar's
// bottom-panel button shows and hides it there. The pane, its shells and its sash are the pane
// tree's own: this module only decides where the terminal stands.
import { computed } from 'nanostores'

import {
  findGroupOfPane,
  type GroupNode,
  isBelowChat,
  isInOwnBand,
  isOutsideChatRow,
  type LayoutNode
} from '@/components/pane-shell/tree/model'
import { $layoutTree, $narrowViewport, $paneVisible, moveTreePane } from '@/components/pane-shell/tree/store'
import { $portalShell } from '@/store/shell-variant'

const TERMINAL = 'terminal'

/** Put the terminal under the chat's zone, unless it already has a zone of its own there (the
 *  drawer, or a full-width band such as Terminal deck's). True when the drawer applies: the redesign
 *  on a wide window. Classic keeps its own layout and below wide the terminal is a sheet. */
export function dockTerminalDrawer(): boolean {
  const tree = $layoutTree.get()

  if (!$portalShell.get() || $narrowViewport.get() || !tree) {
    return false
  }

  const chat = findGroupOfPane(tree, 'workspace')

  if (!chat) {
    return false
  }

  if (!isInOwnBand(tree, TERMINAL)) {
    // The gesture a drag onto the chat's bottom edge makes: it splits the chat's zone, fronts the
    // terminal there and pins it as placed by the user. Its zone opens at the pane's own height.
    moveTreePane(TERMINAL, { groupId: chat.id, pos: 'bottom' })
  }

  return true
}

/** The drawer's own zone: the terminal alone under the chat, inside the chat's row. Its tab rail is
 *  its header, as in T3 Code, so the redesign draws no zone strip above it. A full-width band
 *  (Terminal deck) keeps its strip. */
export function isTerminalDrawerZone(node: GroupNode, tree: LayoutNode | null): boolean {
  return (
    node.panes.length === 1 &&
    node.panes[0] === TERMINAL &&
    isBelowChat(tree, TERMINAL) &&
    !isOutsideChatRow(tree, TERMINAL)
  )
}

/** The drawer is on screen: what the chat bar's button shows as pressed. Below wide the terminal is
 *  a sheet, which the same button opens and closes. */
export const $terminalDrawerOpen = computed(
  [$portalShell, $narrowViewport, $layoutTree, $paneVisible(TERMINAL)],
  (portal, narrow, tree, visible) => portal && visible && (narrow || isInOwnBand(tree, TERMINAL))
)
