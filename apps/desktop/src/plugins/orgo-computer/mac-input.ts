import type RFB from '@novnc/novnc'

import { orgoBridge } from './live-canvas'

// Apple Screen Sharing maps Super to Command and Meta to Option. noVNC's
// Mac-to-PC defaults otherwise translate Option to Mode_switch / AltGr.
const modifiers = new Map([
  ['MetaLeft', 0xffeb],
  ['MetaRight', 0xffec],
  ['AltLeft', 0xffe7],
  ['AltRight', 0xffe8]
])
export function attachMacInput(canvas: HTMLCanvasElement, client: Pick<RFB, 'sendKey'>, id: string) {
  const page = canvas.ownerDocument
  const held = new Set<string>()
  const bridge = orgoBridge()
  let owns = false
  function focus() {
    if (owns || page.activeElement !== canvas || !page.hasFocus()) {
      return
    }
    owns = true
    canvas.dataset.remoteScreen = ''
    canvas.dataset.terminal = ''
    bridge?.setInput(`vnc:${id}`)
  }
  function toggle(code: string, down: boolean) {
    const sym = modifiers.get(code)
    if (!sym || down === held.has(code)) {
      return
    }
    if (down) {
      held.add(code)
    } else {
      held.delete(code)
    }
    client.sendKey(sym, code, down)
  }
  function key(e: KeyboardEvent) {
    if (!owns) {
      return
    }
    if (modifiers.has(e.code)) {
      e.stopImmediatePropagation()
      e.preventDefault()
      toggle(e.code, e.type === 'keydown')
      return
    }
    // Reconcile a chord started before the canvas took focus.
    for (const [prefix, pressed] of [
      ['Meta', e.metaKey],
      ['Alt', e.altKey]
    ] as const) {
      if (!pressed) {
        toggle(prefix + 'Left', false)
        toggle(prefix + 'Right', false)
      } else if (!held.has(prefix + 'Right')) {
        toggle(prefix + 'Left', true)
      }
    }
  }
  function blur() {
    if (!owns) {
      return
    }
    owns = false
    delete canvas.dataset.remoteScreen
    delete canvas.dataset.terminal
    bridge?.setInput(null)
    for (const code of held) {
      toggle(code, false)
    }
  }
  // Servers can repeatedly send transparent cursor shapes during a session.
  function arrow() {
    if (canvas.style.cursor !== 'default') {
      canvas.style.cursor = 'default'
    }
  }
  const observer = new MutationObserver(arrow)
  observer.observe(canvas, { attributes: true, attributeFilter: ['style'] })
  arrow()
  const controller = new AbortController()
  const { signal } = controller
  for (const target of [canvas, window]) {
    target.addEventListener('focus', focus, { signal })
    target.addEventListener('blur', blur, { signal })
  }
  canvas.addEventListener('keydown', key, { capture: true, signal })
  canvas.addEventListener('keyup', key, { capture: true, signal })
  focus()
  return () => {
    controller.abort()
    observer.disconnect()
    blur()
  }
}
