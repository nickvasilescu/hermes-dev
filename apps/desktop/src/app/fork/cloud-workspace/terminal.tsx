import '@xterm/xterm/css/xterm.css'

import { useStore } from '@nanostores/react'
import { useCallback, useLayoutEffect, useRef, useState } from 'react'

import { $terminalTakeover } from '@/app/right-sidebar/store'
import { resolveSurfaceColor, terminalTheme } from '@/app/right-sidebar/terminal/selection'
import { usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { ErrorBanner } from '@/components/ui/error-state'
import { useTheme } from '@/themes/context'

import { useCloudCopy } from './copy'
import { registerDrawer } from './terminal-scope'
import { connectTerminal, type TerminalState } from './terminal-session'
import type { CloudProps } from './use-cloud-read'

export function CloudTerminal({ backend, sessionId }: CloudProps & { backend: string }) {
  const { cost, t } = useCloudCopy()
  const { renderedMode, theme } = useTheme()
  const palette = renderedMode === 'dark' ? (theme.darkTerminal ?? theme.terminal) : theme.terminal
  const [state, setState] = useState<null | TerminalState>(null)
  const host = useRef<HTMLDivElement>(null)
  const session = useRef<ReturnType<typeof connectTerminal> | null>(null)
  const takeover = useStore($terminalTakeover)
  const visible = usePaneVisible() && takeover
  const running = state === 'connected' || state === 'starting'

  const colors = useCallback(() => {
    const ansi = terminalTheme(renderedMode, palette)
    const background = resolveSurfaceColor(ansi.background!)

    return { ...ansi, background, cursorAccent: background }
  }, [palette, renderedMode])

  useLayoutEffect(() => {
    session.current?.setVisible(visible)
  }, [visible])

  useLayoutEffect(() => {
    session.current?.setTheme(colors())
  }, [colors])

  useLayoutEffect(
    () => () => {
      session.current?.dispose()
      session.current = null
    },
    []
  )

  function start() {
    const el = host.current
    if (!el || !visible || el.ownerDocument.visibilityState !== 'visible') {
      return
    }
    session.current?.dispose()
    setState('starting')
    session.current = connectTerminal(sessionId, el, colors(), setState)
  }

  const close = useCallback(() => {
    session.current?.dispose()
    session.current = null
    setState(null)
  }, [])

  useLayoutEffect(() => registerDrawer(sessionId, close), [close, sessionId])

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1 p-2 text-xs text-(--ui-text-secondary)">
      <div className="flex flex-wrap items-center gap-2">
        <Codicon name="cloud" />
        <span>{backend}</span>
        {!running && (
          <Button onClick={start} size="sm" type="button" variant="secondary">
            {t.rightSidebar.terminalOpenInteractive}
          </Button>
        )}
        {!running && <span>{cost}</span>}
        {typeof state === 'number' && <span role="status">{t.statusStack.exit(state)}</span>}
        {state === 'starting' && <span role="status">{t.common.connecting}</span>}
        {state === 'failed' && <ErrorBanner>{t.errors.genericFailure}</ErrorBanner>}
        {state !== null && (
          <Button
            aria-label={t.keybinds.actions['view.closeTerminal']}
            onClick={close}
            size="icon-xs"
            type="button"
            variant="ghost"
          >
            <Codicon name="close" />
          </Button>
        )}
      </div>
      <div
        className="min-h-0 flex-1 overflow-hidden [&_.xterm]:h-full"
        data-interactive-terminal=""
        data-terminal=""
        data-xterm-host=""
        onKeyDown={event => event.stopPropagation()}
        onKeyUp={event => event.stopPropagation()}
        ref={host}
      />
    </div>
  )
}
