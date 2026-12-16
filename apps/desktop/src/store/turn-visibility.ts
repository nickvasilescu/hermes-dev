import { useStore } from '@nanostores/react'
import { computed } from 'nanostores'

import { usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { persistentAtom } from '@/lib/persisted'

import { $findInPage } from './find-in-page'

export const TURN_VISIBILITIES = ['all', 'hide-successful', 'hide-all', 'zen'] as const
export type TurnVisibility = (typeof TURN_VISIBILITIES)[number]

// Renderer-only: keep this key out of shared UI preferences and gateway configuration.
export const $turnVisibility = persistentAtom<TurnVisibility>('hermes.desktop.turnVisibility.v1', 'all', {
  decode: raw => TURN_VISIBILITIES.find(mode => mode === raw) ?? 'all',
  encode: mode => mode
})

export function setTurnVisibility(mode: TurnVisibility): void {
  $turnVisibility.set(mode)
}

export function cycleTurnVisibility(): void {
  const next = TURN_VISIBILITIES.indexOf($turnVisibility.get()) + 1
  setTurnVisibility(TURN_VISIBILITIES[next] ?? 'all')
}

// Only opening/closing Find affects the transcript, not each query or match change.
const $findActive = computed($findInPage, state => state.active)

/** The portal transcript may temporarily reveal intermediate messages without changing the saved mode. */
export function useRevealTurnActivity(): boolean {
  const visible = usePaneVisible()
  const finding = useStore($findActive)

  return visible && finding
}
