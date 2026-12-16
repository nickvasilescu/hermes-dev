import { useStore } from '@nanostores/react'

import { $openPanelsOnTurnEnd } from '@/store/turn-end-panels'

import { ToggleRow } from './primitives'

/** T3's "Open pull requests and changes panels proactively": this window's preference, off by default. */
export function TurnEndPanelsSetting() {
  const on = useStore($openPanelsOnTurnEnd)

  return (
    <ToggleRow
      checked={on}
      description="When the chat you're looking at finishes a turn, open the changes pane if it edited files, and the PR card if its pull request changed. Chats in the background never open anything."
      label="Open changes and PR panels when a turn finishes"
      onChange={next => $openPanelsOnTurnEnd.set(next)}
    />
  )
}
