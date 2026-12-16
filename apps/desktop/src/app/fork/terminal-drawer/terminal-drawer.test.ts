// @vitest-environment jsdom
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import { DEFAULT_TREE, TERMINAL_TREE } from '@/app/contrib/layout-presets'
import { prepareDeveloperToolPanel, toggleDeveloperToolPanel } from '@/app/redesign/developer-tool-panel'
import { $terminalCollapsedRail, $terminalTakeover, setTerminalTakeover } from '@/app/right-sidebar/store'
import { toggleTerminalPane } from '@/app/right-sidebar/terminal/reveal-focus'
import {
  findGroupOfPane,
  findParentSplit,
  group,
  isBelowChat,
  isInOwnBand,
  type LayoutNode,
  split
} from '@/components/pane-shell/tree/model'
import {
  $collapsedTreeSides,
  $dismissedPanes,
  $hiddenTreePanes,
  $layoutTree,
  $narrowViewport,
  $userPlacedPanes,
  bindToolPaneCollapse,
  isPaneVisible
} from '@/components/pane-shell/tree/store'
import { registry } from '@/contrib/registry'
import { setInterfaceMode } from '@/store/interface-mode'
import { closeOverviewPane, OVERVIEW_PANE_ID } from '@/store/overview-pane'
import { $shellChoice } from '@/store/shell-variant'

import { $terminalDrawerOpen, dockTerminalDrawer, isTerminalDrawerZone } from './terminal-drawer'
import { toggleTerminalDrawer } from './terminal-drawer-toggle'

// The redesign's usual arrangement: chats, the chat, and one side panel holding every tool.
const SIDE_PANEL_TREE = split('row', [
  group(['sessions'], { id: 'grp-sessions' }),
  group(['workspace'], { id: 'grp-main' }),
  group(['files', OVERVIEW_PANE_ID, 'review', 'terminal'], { active: OVERVIEW_PANE_ID, id: 'grp-panel' })
])

const tree = (): LayoutNode => $layoutTree.get()!

/** The drawer's shape: the terminal alone in a zone, in a column directly under the chat's zone. */
function expectDrawer(): void {
  const drawer = findGroupOfPane(tree(), 'terminal')!
  const column = findParentSplit(tree(), drawer.id)!

  expect(drawer.panes).toEqual(['terminal'])
  expect(column.orientation).toBe('column')
  expect(column.children.map(child => child.id)).toEqual(['grp-main', drawer.id])
}

beforeAll(() => {
  registry.registerMany([
    { area: 'panes', data: { placement: 'left' }, id: 'sessions', render: () => null, title: 'sessions' },
    {
      area: 'panes',
      data: { placement: 'main', uncloseable: true },
      id: 'workspace',
      render: () => null,
      title: 'chat'
    },
    { area: 'panes', data: { placement: 'right' }, id: 'files', render: () => null, title: 'files' },
    { area: 'panes', data: { placement: 'right' }, id: 'review', render: () => null, title: 'review' },
    { area: 'panes', data: { placement: 'right' }, id: OVERVIEW_PANE_ID, render: () => null, title: 'overview' },
    {
      area: 'panes',
      data: { placement: 'bottom', lifecycleKeepAlive: true },
      id: 'terminal',
      render: () => null,
      title: 'terminal'
    }
  ])
  bindToolPaneCollapse(
    'terminal',
    $terminalTakeover,
    () => setTerminalTakeover(false),
    () => setTerminalTakeover(true),
    $terminalCollapsedRail
  )
})

beforeEach(() => {
  setInterfaceMode('advanced')
  $shellChoice.set(true)
  $layoutTree.set(SIDE_PANEL_TREE)
  setTerminalTakeover(false)
})

afterEach(() => {
  setTerminalTakeover(false)
  $layoutTree.set(null)
  $collapsedTreeSides.set(new Set())
  $dismissedPanes.set(new Set())
  $hiddenTreePanes.set(new Set())
  $userPlacedPanes.set(new Set())
  $narrowViewport.set(false)
  $shellChoice.set(null)
  closeOverviewPane()
})

describe('where a pane stands below the chat', () => {
  it('reads the drawer and a full-width band as below the chat, a side-panel tab or a chat tab as not', () => {
    const drawer = split('row', [group(['sessions']), split('column', [group(['workspace']), group(['terminal'])])])

    expect(isBelowChat(drawer, 'terminal')).toBe(true)
    expect(isBelowChat(TERMINAL_TREE, 'terminal')).toBe(true)
    expect(isBelowChat(SIDE_PANEL_TREE, 'terminal')).toBe(false)
    expect(isBelowChat(DEFAULT_TREE, 'terminal')).toBe(false)
    expect(isBelowChat(split('column', [group(['workspace', 'terminal']), group(['files'])]), 'terminal')).toBe(false)
    expect(isInOwnBand(drawer, 'terminal')).toBe(true)
    expect(isInOwnBand(SIDE_PANEL_TREE, 'terminal')).toBe(false)
  })

  it("draws no zone strip over the drawer, whose tab rail is its header, but keeps a full-width band's", () => {
    const zone = group(['terminal'], { id: 'grp-drawer' })
    const drawer = split('row', [group(['sessions']), split('column', [group(['workspace']), zone])])

    expect(isTerminalDrawerZone(zone, drawer)).toBe(true)
    expect(isTerminalDrawerZone(findGroupOfPane(TERMINAL_TREE, 'terminal')!, TERMINAL_TREE)).toBe(false)
    expect(isTerminalDrawerZone(findGroupOfPane(SIDE_PANEL_TREE, 'terminal')!, SIDE_PANEL_TREE)).toBe(false)
  })
})

describe('the terminal drawer', () => {
  it('opens the terminal under the chat, leaving the right panel its own column', () => {
    toggleTerminalDrawer()

    expectDrawer()
    expect(isPaneVisible('terminal')).toBe(true)
    expect($terminalDrawerOpen.get()).toBe(true)
    expect(findGroupOfPane(tree(), OVERVIEW_PANE_ID)?.panes).toEqual(['files', OVERVIEW_PANE_ID, 'review'])
  })

  it('stays put when another tool opens in the side panel, and when the right panel is hidden', () => {
    toggleTerminalDrawer()
    const drawerId = findGroupOfPane(tree(), 'terminal')!.id

    prepareDeveloperToolPanel('files')
    toggleDeveloperToolPanel()
    toggleDeveloperToolPanel()

    expect(findGroupOfPane(tree(), 'terminal')?.id).toBe(drawerId)
    expect(isPaneVisible('terminal')).toBe(true)
  })

  it('hides on the next press and reopens in the same drawer, keeping the pane in the tree', () => {
    toggleTerminalDrawer()
    const drawerId = findGroupOfPane(tree(), 'terminal')!.id

    toggleTerminalDrawer()
    expect(isPaneVisible('terminal')).toBe(false)
    expect($terminalDrawerOpen.get()).toBe(false)
    expect(findGroupOfPane(tree(), 'terminal')?.id).toBe(drawerId)

    toggleTerminalDrawer()
    expect(isPaneVisible('terminal')).toBe(true)
    expect(findGroupOfPane(tree(), 'terminal')?.id).toBe(drawerId)
  })

  it('brings a terminal showing as a side-panel tab down into the drawer instead of closing it', () => {
    setTerminalTakeover(true)
    expect(isPaneVisible('terminal')).toBe(true)
    expect($terminalDrawerOpen.get()).toBe(false)

    toggleTerminalDrawer()

    expectDrawer()
    expect(isPaneVisible('terminal')).toBe(true)
  })

  it('is where Ctrl+` and the palette open the terminal too', () => {
    toggleTerminalPane()

    expectDrawer()
    expect(isPaneVisible('terminal')).toBe(true)
  })

  it('leaves a full-width bottom band (Terminal deck) where it is', () => {
    $layoutTree.set(TERMINAL_TREE)

    expect(dockTerminalDrawer()).toBe(true)
    expect($layoutTree.get()).toBe(TERMINAL_TREE)
  })

  it.each(['classic', 'narrow'])('keeps the %s layout as it is', mode => {
    // Each shell keeps its own arrangement: seed the one this mode lands in.
    $shellChoice.set(mode !== 'classic')
    $narrowViewport.set(mode === 'narrow')
    $layoutTree.set(SIDE_PANEL_TREE)

    expect(dockTerminalDrawer()).toBe(false)
    expect($layoutTree.get()).toBe(SIDE_PANEL_TREE)
  })
})
