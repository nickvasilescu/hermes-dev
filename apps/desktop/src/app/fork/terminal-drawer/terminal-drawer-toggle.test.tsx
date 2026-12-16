import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeAll, beforeEach, expect, it } from 'vitest'

import { PortalConversationHeader } from '@/app/redesign/portal-conversation-header'
import { PortalStatusBar } from '@/app/redesign/portal-status-bar'
import { $terminalCollapsedRail, $terminalTakeover, setTerminalTakeover } from '@/app/right-sidebar/store'
import { $workspaceIsPage } from '@/app/routes'
import { group, split } from '@/components/pane-shell/tree/model'
import { $layoutTree, $narrowViewport, bindToolPaneCollapse } from '@/components/pane-shell/tree/store'
import { registry } from '@/contrib/registry'
import { en } from '@/i18n/en'
import { setInterfaceMode } from '@/store/interface-mode'
import { OVERVIEW_PANE_ID } from '@/store/overview-pane'
import { $portalStatusBarOpen, setPortalStatusBarOpen } from '@/store/portal-status-bar'
import { $shellChoice } from '@/store/shell-variant'
import { stubMenuDomApis, stubResizeObserver } from '@/test/jsdom'

beforeAll(() => {
  registry.registerMany([
    {
      area: 'panes',
      data: { placement: 'main', uncloseable: true },
      id: 'workspace',
      render: () => null,
      title: 'chat'
    },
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
  stubMenuDomApis()
  stubResizeObserver()
  setInterfaceMode('advanced')
  $shellChoice.set(true)
  $workspaceIsPage.set(false)
  $layoutTree.set(
    split('row', [group(['workspace'], { id: 'grp-main' }), group([OVERVIEW_PANE_ID, 'terminal'], { id: 'grp-panel' })])
  )
  setTerminalTakeover(false)
})

afterEach(() => {
  cleanup()
  setTerminalTakeover(false)
  setPortalStatusBarOpen(true)
  $layoutTree.set(null)
  $narrowViewport.set(false)
  $shellChoice.set(null)
})

const renderHeader = () =>
  render(
    <MemoryRouter>
      <PortalConversationHeader paneId="workspace" />
    </MemoryRouter>
  )

it('puts the terminal drawer toggle right before the right-panel toggle in the chat bar, as T3 Code does', () => {
  const { container } = renderHeader()
  const buttons = [...container.querySelectorAll<HTMLElement>('[data-slot="portal-chat-bar-tools"] button')]
  const slots = buttons.map(button => button.dataset.slot)
  const drawer = slots.indexOf('portal-terminal-drawer-toggle')

  expect(drawer).toBeGreaterThanOrEqual(0)
  expect(slots[drawer + 1]).toBe('portal-side-panel-toggle')
})

it('opens the drawer from the chat bar and shows it pressed, then hides it again', () => {
  renderHeader()
  const toggle = screen.getByRole('button', { name: en.shell.statusbar.showTerminal })

  expect(toggle.getAttribute('aria-pressed')).toBe('false')
  fireEvent.click(toggle)

  expect(toggle.getAttribute('aria-pressed')).toBe('true')
  expect(toggle.getAttribute('aria-label')).toBe(en.shell.statusbar.hideTerminal)

  fireEvent.click(toggle)
  expect(toggle.getAttribute('aria-pressed')).toBe('false')
})

it('opens and closes the status bar from the View menu', () => {
  renderHeader()
  const view = screen.getByRole('button', { name: en.keybinds.categories.view })

  fireEvent.pointerDown(view, { button: 0, ctrlKey: false, pointerType: 'mouse' })
  fireEvent.click(screen.getByRole('menuitem', { name: 'Status bar' }))

  expect($portalStatusBarOpen.get()).toBe(false)
})

it('leaves the window corner empty while the status bar is collapsed, and collapses it from its chevron', () => {
  // The bar portals itself to the body: look there, not in the render container.
  const { baseElement } = render(
    <MemoryRouter>
      <PortalStatusBar />
    </MemoryRouter>
  )

  fireEvent.click(screen.getByRole('button', { name: 'Collapse status bar' }))

  expect($portalStatusBarOpen.get()).toBe(false)
  expect(baseElement.querySelector('[data-slot="portal-status-bar"]')).toBeNull()
  expect(baseElement.querySelector('[data-slot="portal-status-bar-toggle"]')).toBeNull()
})
