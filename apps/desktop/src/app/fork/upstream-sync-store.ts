// Fork-only (FORK.md): the upstream-sync item's live state, shared by the controller that polls it
// (upstream-sync-item.tsx, dev runs only) and the surfaces that draw it (the rail row and the
// status bar). Stays null everywhere else, so the surfaces render nothing.
import { atom } from 'nanostores'

import type { UpstreamSyncView } from './upstream-sync-view'

export interface UpstreamSyncItem {
  onSelect: () => void
  view: UpstreamSyncView
}

export const $upstreamSync = atom<null | UpstreamSyncItem>(null)
