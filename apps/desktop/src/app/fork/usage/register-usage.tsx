// Fork-only (FORK.md): the Usage page's doors besides the rail row — its route, a ⌘K row and ⌘U —
// registered through the same contribution areas bundled plugins use, so no upstream route table
// changes. Imported for its side effect by the rail row's module; re-registering (HMR) replaces
// the entries by id.
import { lazy } from 'react'

import { PALETTE_AREA, type PaletteContribution } from '@/app/command-palette/contrib'
import { registry } from '@/contrib/registry'
import { type KeybindContribution, KEYBINDS_AREA } from '@/lib/keybinds/actions'

import { type RouteContribution, ROUTES_AREA, syncWorkspaceRoute } from '../../routes'

import { USAGE_COPY as copy } from './usage-copy'

export const USAGE_ROUTE = '/usage'

const OPEN_ACTION = 'fork.usage.open'

const UsagePage = lazy(() => import('./usage-page').then(module => ({ default: module.UsagePage })))

/** The router follows the hash; the reveal fronts the page when a tile has focus (host.navigate). */
export function openUsagePage(): void {
  window.location.hash = `#${USAGE_ROUTE}`
  syncWorkspaceRoute(USAGE_ROUTE)
}

registry.registerMany([
  {
    id: 'fork-usage-page',
    area: ROUTES_AREA,
    data: { path: USAGE_ROUTE } satisfies RouteContribution,
    render: () => <UsagePage />,
    source: 'core',
    title: copy.title
  },
  {
    id: 'fork-usage-open',
    area: PALETTE_AREA,
    data: {
      id: OPEN_ACTION,
      action: OPEN_ACTION,
      keywords: [...copy.palette.keywords],
      label: copy.palette.open,
      run: openUsagePage
    } satisfies PaletteContribution,
    source: 'core'
  },
  {
    id: 'fork-usage-open',
    area: KEYBINDS_AREA,
    data: {
      id: OPEN_ACTION,
      category: 'view',
      defaults: ['mod+u'],
      label: copy.palette.open,
      run: openUsagePage
    } satisfies KeybindContribution,
    source: 'core'
  }
])
