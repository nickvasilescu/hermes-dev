import { FitAddon } from '@xterm/addon-fit'
import { type ITheme, Terminal } from '@xterm/xterm'

import { registerTerminalContextMenu } from '@/app/right-sidebar/terminal/terminal-context-menu'
import {
  $terminalFontFamily,
  resolveTerminalFontFamily,
  scaledTerminalFontSize
} from '@/app/right-sidebar/terminal/terminal-font'
import { isElementInHiddenPane } from '@/components/pane-shell/pane-visibility'
import { cloudRequest } from '@/store/cloud-workspace'

export type TerminalState = 'starting' | 'connected' | 'failed' | number

/** A single reader/writer owns this cursor. Never retry uncertain writes or flush pending
 * keystrokes into a new terminal. No local bridge, persistence, automatic link or clipboard add-ons. */
export function connectTerminal(
  sessionId: string,
  host: HTMLElement,
  theme: ITheme,
  setState: (value: TerminalState) => void
) {
  const term = new Terminal({
    cursorBlink: true,
    disableStdin: true,
    fontFamily: resolveTerminalFontFamily($terminalFontFamily.get()),
    fontSize: scaledTerminalFontSize(),
    linkHandler: { activate: () => {} },
    minimumContrastRatio: 4.5,
    theme
  })
  const fit = new FitAddon()
  term.loadAddon(fit)
  term.open(host)
  fit.fit()
  term.focus()

  const doc = host.ownerDocument
  let visible = true
  let intersects = true
  let stopped = false
  let pending = false
  let id: string | undefined
  let timer: number | undefined
  let cursor = 0
  let input = ''
  let inputEpoch = 0
  const encoder = new TextEncoder()
  // The gateway caps terminal_io at 8192 UTF-8 bytes. encodeInto stops before
  // a partial code point and reports the matching UTF-16 slice boundary.
  const windowBytes = new Uint8Array(8192)
  let size: { cols: number; rows: number } | undefined

  function active() {
    return (
      !stopped &&
      visible &&
      intersects &&
      doc.visibilityState === 'visible' &&
      host.isConnected &&
      !isElementInHiddenPane(host)
    )
  }

  function close(terminal_id: string) {
    // An unmount or remote exit can race with the gateway already releasing the session.
    void cloudRequest(sessionId, { action: 'terminal_close', terminal_id }).catch(() => undefined)
  }

  function stop(state?: TerminalState) {
    if (stopped) {
      return
    }
    stopped = true
    window.clearTimeout(timer)
    input = ''
    term.options.disableStdin = true
    if (id) {
      close(id)
    }
    if (state !== undefined) {
      setState(state)
    }
  }

  function schedule(delay: number) {
    if (active() && !pending && id) {
      window.clearTimeout(timer)
      timer = window.setTimeout(() => void pump(), delay)
    }
  }

  async function pump() {
    if (!active() || pending || !id) {
      return
    }
    pending = true
    const epoch = inputEpoch
    const length = input ? encoder.encodeInto(input, windowBytes).read : 0
    const text = input.slice(0, length)
    const resize = size
    const params = { action: 'terminal_io' as const, terminal_id: id, cursor, ...(text && { text }), ...resize }
    input = input.slice(length)
    size = undefined
    try {
      const result = await cloudRequest(sessionId, params)
      pending = false
      if (stopped) {
        return
      }
      if (result.status === 'busy') {
        // The worker explicitly rejected this chunk before writing. Never put
        // keys back after hiding the pane, or replay an ambiguous failure.
        if (epoch === inputEpoch) {
          input = text + input
          size ??= resize
        }
        schedule(200)
        return
      }
      if (result.text) {
        term.write(result.text)
      }
      if (typeof result.exit_code === 'number') {
        stop(result.exit_code)
        return
      }
      if (typeof result.cursor !== 'number' || !Number.isSafeInteger(result.cursor) || result.cursor < cursor) {
        stop('failed')
        return
      }
      cursor = result.cursor
      schedule(input || size ? 0 : result.text ? 100 : 350)
    } catch {
      stop('failed')
    }
  }

  function send(text: string) {
    if (id && active()) {
      input += text
      schedule(8)
    }
  }

  term.onData(send)
  term.onResize(next => {
    size = next
    schedule(40)
  })
  const unregister = registerTerminalContextMenu(host, {
    getSelection: () => term.getSelection(),
    paste: text => {
      if (active()) {
        term.paste(text)
      }
    },
    reload: () => send('\x12'),
    selectAll: () => term.selectAll(),
    wordErase: () => {
      send('\x17')
      return true
    }
  })

  function syncVisibility() {
    if (active()) {
      fit.fit()
      schedule(0)
    } else {
      inputEpoch++
      input = ''
      window.clearTimeout(timer)
      term.blur()
    }
  }

  const observer = new IntersectionObserver(([entry]) => {
    intersects = entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0
    syncVisibility()
  })
  const resize = new ResizeObserver(() => {
    if (active()) {
      fit.fit()
    }
  })
  observer.observe(host)
  resize.observe(host)
  doc.addEventListener('visibilitychange', syncVisibility)

  async function open() {
    try {
      const result = await cloudRequest(sessionId, { action: 'terminal_open', cols: term.cols, rows: term.rows })
      if (!result.terminal_id) {
        stop('failed')
        return
      }
      if (stopped) {
        close(result.terminal_id)
        return
      }
      id = result.terminal_id
      cursor = result.cursor ?? 0
      term.options.disableStdin = false
      setState('connected')
      void pump()
    } catch {
      stop('failed')
    }
  }
  void open()

  return {
    setVisible(next: boolean) {
      visible = next
      syncVisibility()
    },
    setTheme(next: ITheme) {
      term.options.theme = next
    },
    dispose() {
      stop()
      unregister()
      observer.disconnect()
      resize.disconnect()
      doc.removeEventListener('visibilitychange', syncVisibility)
      term.dispose()
    }
  }
}
