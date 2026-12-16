// Fork-only (FORK.md): the chat bar's bottom-panel button, beside the right-panel one as in T3 Code.
import './terminal-drawer.css'

import { useStore } from '@nanostores/react'
import type { PointerEvent } from 'react'

import { focusRevealedTerminal, toggleTerminalPane } from '@/app/right-sidebar/terminal/reveal-focus'
import { TitlebarIcon } from '@/app/shell/titlebar-icon'
import { isPaneVisible } from '@/components/pane-shell/tree/store'
import { Button } from '@/components/ui/button'
import { Tip, TipKeybindLabel } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'

import { $terminalDrawerOpen, dockTerminalDrawer } from './terminal-drawer'

/** Hide the drawer while it is open. Otherwise open the terminal in it, and a terminal showing as a
 *  side-panel tab comes down into the drawer instead of closing. */
export function toggleTerminalDrawer(): void {
  if ($terminalDrawerOpen.get() || !isPaneVisible('terminal')) {
    toggleTerminalPane()

    return
  }

  dockTerminalDrawer()
  focusRevealedTerminal()
}

// The chat bar's own controls keep a press to themselves: the band under them drags the window.
const keepPress = (event: PointerEvent) => event.stopPropagation()

export function TerminalDrawerToggle({ variant = 'chrome' }: { variant?: 'chrome' | 'simple' }) {
  const { t } = useI18n()
  const open = useStore($terminalDrawerOpen)
  const label = open ? t.shell.statusbar.hideTerminal : t.shell.statusbar.showTerminal
  const icon = <TitlebarIcon name="layout-panel" />

  return (
    <Tip label={<TipKeybindLabel actionId="view.showTerminal" text={label} />} placement="toolbar">
      {variant === 'simple' ? (
        <button
          aria-label={label}
          aria-pressed={open}
          className="portal-simple-panel-toggle [-webkit-app-region:no-drag]"
          data-active={open || undefined}
          data-slot="portal-terminal-drawer-toggle"
          onClick={toggleTerminalDrawer}
          onPointerDown={keepPress}
          type="button"
        >
          {icon}
        </button>
      ) : (
        <Button
          aria-label={label}
          aria-pressed={open}
          className="portal-chrome-button"
          data-slot="portal-terminal-drawer-toggle"
          onClick={toggleTerminalDrawer}
          onPointerDown={keepPress}
          size="icon-titlebar"
          type="button"
          variant="ghost"
        >
          {icon}
        </Button>
      )}
    </Tip>
  )
}
