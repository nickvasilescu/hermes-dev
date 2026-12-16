import { useStore } from '@nanostores/react'

import { $showComposerShipBar } from '@/store/ship-composer-bar'

import { ToggleRow } from './primitives'

/** Toggle for the compact git changes & PR strip docked above the composer (bb-style). */
export function ComposerShipBarSetting() {
  const on = useStore($showComposerShipBar)

  return (
    <ToggleRow
      checked={on}
      description="When a chat's repo has uncommitted edits or an open pull request, show a compact bar right above the composer with diff stats, PR status, and the next action."
      label="Show git changes and PR bar above composer"
      onChange={next => $showComposerShipBar.set(next)}
    />
  )
}
