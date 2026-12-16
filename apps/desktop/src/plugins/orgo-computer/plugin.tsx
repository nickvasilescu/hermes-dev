/**
 * Orgo Computer — a shared Orgo cloud computer as its own page, opened from the left sidebar: its
 * live screen (H.264, hardware decode, direct peer link first) and sound, drawn by Hermes itself
 * with nothing running on this Mac. Agents reach the same computer through Orgo's hosted MCP
 * server (`orgo-cloud` in config.yaml), so a person and every agent share it.
 *
 * Doors: the sidebar's Computer row, ⌘K "Open Orgo computer" and ⌘⌥O / Ctrl+Alt+O. Every agent's
 * Overview pane also shows the computer live (watch only) under its status.
 */

import {
  type HermesPlugin,
  host,
  type KeybindContribution,
  KEYBINDS_AREA,
  OVERVIEW_SECTION_AREA,
  type OverviewSectionContribution,
  PALETTE_AREA,
  type PaletteContribution,
  type RouteContribution,
  ROUTES_AREA,
  SIDEBAR_NAV_AREA,
  type SidebarNavContribution
} from '@hermes/plugin-sdk'

import { ComputerGrid } from './computer-grid'
import { COMPUTER_PATH, ComputerOverviewSection } from './computer-overview'
import { $computerTarget, readTarget } from './target'

const ID = 'orgo-computer'
const OPEN_ACTION = 'orgo-computer.open'
const PATH = COMPUTER_PATH
const STORAGE_KEY = 'local.computer'

const openComputer = () => host.navigate(PATH)

const plugin: HermesPlugin = {
  id: ID,
  name: 'Orgo Computer',
  description: 'A shared Orgo cloud computer on its own page: its live screen and sound.',
  register(ctx) {
    $computerTarget.set(readTarget(ctx.storage.get(STORAGE_KEY, null)))
    ctx.onDispose($computerTarget.listen(target => ctx.storage.set(STORAGE_KEY, target)))

    ctx.registerMany([
      {
        id: 'page',
        area: ROUTES_AREA,
        data: { path: PATH } satisfies RouteContribution,
        render: () => <ComputerGrid />
      },
      {
        id: 'overview',
        area: OVERVIEW_SECTION_AREA,
        data: { render: props => <ComputerOverviewSection {...props} /> } satisfies OverviewSectionContribution
      },
      {
        id: 'nav',
        area: SIDEBAR_NAV_AREA,
        order: 40,
        data: { codicon: 'device-desktop', label: 'Computer', path: PATH } satisfies SidebarNavContribution
      },
      {
        id: 'open',
        area: PALETTE_AREA,
        data: {
          id: OPEN_ACTION,
          action: OPEN_ACTION,
          label: 'Open Orgo computer',
          keywords: ['orgo', 'computer', 'screen', 'desktop', 'vm'],
          detail: () => $computerTarget.get().name,
          run: openComputer
        } satisfies PaletteContribution
      },
      {
        id: 'open',
        area: KEYBINDS_AREA,
        data: {
          id: OPEN_ACTION,
          category: 'view',
          defaults: ['mod+alt+o'],
          label: 'Open Orgo computer',
          run: openComputer
        } satisfies KeybindContribution
      }
    ])
  }
}

export default plugin
