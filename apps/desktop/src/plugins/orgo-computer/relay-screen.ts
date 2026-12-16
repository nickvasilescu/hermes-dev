/**
 * The live screen: frames from the relay decoded with WebCodecs (hardware first, tuned for latency)
 * and drawn straight to a canvas, with the computer's own cursor image. While the canvas has focus,
 * mouse, wheel, keys and paste go to the computer. Plain DOM, no React: nothing here re-renders per
 * frame. Ported from pc.new's RelayCanvas.
 */

import { RelayClipboard } from './relay-clipboard'
import { RelayKeyboard } from './relay-keyboard'
import { GrantRefusedError, openDirectLink, openRelayLink, type StreamLink } from './relay-link'
import {
  CLOSE_TAKEN,
  encodeAck,
  encodeInput,
  h264Codec,
  type InputEvent,
  parseMessage,
  type RelayMessage
} from './relay-protocol'

export type ScreenStatus =
  | { control: boolean; fps: number; height: number; kind: 'live'; transport: 'direct' | 'relay'; width: number }
  | { detail: string; kind: 'lost' }
  | { kind: 'connecting' }
  | { kind: 'expired' }
  | { kind: 'taken' }
  | { kind: 'unsupported' }

export interface ScreenConnection {
  choiceOnly?: boolean
  directUrl?: string
  grant: string
  streamUrl: string
}

const BUTTONS: Record<number, 1 | 2 | 3> = { 0: 1, 1: 2, 2: 3 }
const MAX_RETRIES = 5
const MOVE_INTERVAL_MS = 4
// A direct link that drops sooner than this is treated as not working here; the relay takes over.
const DIRECT_PROVEN_MS = 8000
const CONTROL_PATH = '/stream?take=1'
const WATCH_PATH = '/stream?view=1'

function wheelSteps(event: WheelEvent, axis: 0 | 1): number {
  const delta = axis ? event.deltaX : event.deltaY
  const legacy =
    (axis ? (event as { wheelDeltaX?: number }).wheelDeltaX : (event as { wheelDeltaY?: number }).wheelDeltaY) ?? 0

  if (legacy) {
    return -legacy / 120
  }

  return event.deltaMode === 1 ? delta / 3 : event.deltaMode === 2 ? delta : delta / 80
}

export class RelayScreen {
  private readonly ctx: CanvasRenderingContext2D
  private readonly cursorCanvas = document.createElement('canvas')
  private link: null | StreamLink = null
  private decoder: null | VideoDecoder = null
  private pending: { arrived: number; seq: number }[] = []
  private attempt = 0
  private generation = 0
  private retries = 0
  private drawn = 0
  private buttons = 0
  private readonly keyboard = new RelayKeyboard(event => this.send(event))
  private lastMoveAt = 0
  private directDown = false
  private disposed = false
  private sawFrame = false
  private control = false
  private focused = false
  private afterPaste: KeyboardEvent[] | null = null
  private clipboard: RelayClipboard | null = null
  private readonly onClipboardError: (message: string) => void
  private moveQueued: null | { x: number; y: number } = null
  private retryTimer: null | ReturnType<typeof setTimeout> = null
  private moveTimer: null | ReturnType<typeof setTimeout> = null
  private drawTimer: null | ReturnType<typeof setTimeout> = null
  /** The newest decoded frame waiting for its paint slot when draws are capped. */
  private heldFrame: null | VideoFrame = null
  private lastDrawAt = 0
  private readonly minDrawGapMs: number
  private readonly fpsTimer: ReturnType<typeof setInterval>
  private readonly wheelRemainder = [0, 0]
  private readonly listeners: [EventTarget, string, EventListener, AddEventListenerOptions?][]

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly conn: ScreenConnection,
    private readonly onStatus: (status: ScreenStatus) => void,
    {
      maxFps,
      onClipboardError = () => {},
      watch = false
    }: {
      /** Paint at most this often (a thumbnail). Every frame is still decoded and acknowledged. */
      maxFps?: number
      onClipboardError?: (message: string) => void
      /** Watch only: no input, and the person's control of the screen elsewhere is never taken. */
      watch?: boolean
    } = {}
  ) {
    this.onClipboardError = onClipboardError
    this.minDrawGapMs = maxFps ? 1000 / maxFps : 0
    this.ctx = canvas.getContext('2d', { alpha: false, desynchronized: true })!
    this.fpsTimer = setInterval(() => {
      this.reportFps()
      this.drawn = 0
    }, 1000)
    this.listeners = [
      [
        canvas,
        'onpointerrawupdate' in canvas ? 'pointerrawupdate' : 'pointermove',
        this.onPointerMove as EventListener
      ],
      [canvas, 'pointerdown', (e => this.onPointerButton(e as PointerEvent, true)) as EventListener],
      [canvas, 'pointerup', (e => this.onPointerButton(e as PointerEvent, false)) as EventListener],
      [canvas, 'wheel', this.onWheel as EventListener, { passive: false }],
      [canvas, 'keydown', this.onKey as EventListener],
      [canvas, 'keyup', this.onKey as EventListener],
      [canvas, 'focus', this.focus],
      [canvas, 'blur', this.blur],
      [window, 'focus', this.focus],
      [window, 'blur', this.blur],
      [canvas, 'contextmenu', e => e.preventDefault()],
      [document, 'copy', this.onCopy],
      [document, 'cut', this.onCopy],
      [document, 'paste', this.onPaste as EventListener]
    ]

    if (typeof VideoDecoder === 'undefined' || typeof EncodedVideoChunk === 'undefined') {
      onStatus({ kind: 'unsupported' })

      return
    }

    if (!watch) {
      for (const [target, type, fn, options] of this.listeners) {
        if (conn.choiceOnly && ['copy', 'cut', 'paste', 'keydown', 'keyup'].includes(type)) {
          continue
        }
        target.addEventListener(type, fn, options)
      }
    }

    this.connect(watch ? WATCH_PATH : CONTROL_PATH)
  }

  dispose() {
    this.disposed = true
    clearInterval(this.fpsTimer)
    this.clearTimer('retryTimer')
    this.clearTimer('moveTimer')

    for (const [target, type, fn] of this.listeners) {
      target.removeEventListener(type, fn)
    }

    this.blur()

    this.resetDecoder()
    this.attempt++
    const last = this.link
    this.link = null
    last?.close(1000, 'unmount')
  }

  private clearTimer(name: 'drawTimer' | 'moveTimer' | 'retryTimer') {
    const timer = this[name]

    if (timer) {
      clearTimeout(timer)
      this[name] = null
    }
  }

  private reportFps() {
    if (this.generation && this.link?.open && this.sawFrame) {
      this.onStatus({
        control: this.control,
        fps: this.drawn,
        height: this.canvas.height,
        kind: 'live',
        transport: this.link.kind,
        width: this.canvas.width
      })
    }
  }

  private resetDecoder() {
    this.clearTimer('drawTimer')
    this.heldFrame?.close()
    this.heldFrame = null

    try {
      this.decoder?.close()
    } catch {
      // already closed
    }

    this.decoder = null
    this.pending = []
  }

  private send(event: InputEvent) {
    if (!this.control || !this.generation || !this.link?.open) {
      return
    }

    const masks =
      event.type === 'releaseAll' || event.type === 'text'
        ? { buttons: 0, modifiers: 0 }
        : { buttons: this.buttons, modifiers: this.keyboard.modifiers }

    try {
      this.link.send(encodeInput({ ...event, ...masks }, this.generation, 0))
    } catch {
      // a closing link drops input
    }
  }

  private flushPointer() {
    this.clearTimer('moveTimer')

    if (!this.moveQueued) {
      return
    }

    const point = this.moveQueued
    this.moveQueued = null
    this.lastMoveAt = performance.now()
    this.send({ type: 'pointerMove', ...point })
  }

  private readonly focus = () => {
    const page = this.canvas.ownerDocument
    if (this.focused || !this.control || !this.generation || page.activeElement !== this.canvas || !page.hasFocus()) {
      return
    }
    this.focused = true
    this.canvas.dataset.remoteScreen = ''
    this.canvas.dataset.terminal = ''
    const desktop = window.hermesDesktop
    if (!this.conn.choiceOnly && desktop?.orgoStream) {
      desktop.orgoStream.setInput(this.conn.grant)
      this.clipboard = new RelayClipboard(this.conn.grant, desktop, desktop.orgoStream, this.onClipboardError)
    }
  }

  private readonly blur = () => {
    if (this.focused) {
      this.focused = false
      delete this.canvas.dataset.remoteScreen
      delete this.canvas.dataset.terminal
      this.clipboard?.dispose()
      this.clipboard = null
      if (!this.conn.choiceOnly) {
        window.hermesDesktop?.orgoStream?.setInput(null)
      }
    }
    this.releaseAll()
  }

  private releaseAll() {
    this.afterPaste = null
    this.flushPointer()

    if (this.buttons || this.keyboard.pressed) {
      this.send({ type: 'releaseAll' })
    }

    this.buttons = 0
    this.keyboard.reset()
  }

  private showCursor(msg: Extract<RelayMessage, { type: 'cursor' }>) {
    const cursorCtx = this.cursorCanvas.getContext('2d')

    if (!msg.width || !cursorCtx) {
      this.canvas.style.cursor = 'default'

      return
    }

    if (this.cursorCanvas.width !== msg.width || this.cursorCanvas.height !== msg.height) {
      this.cursorCanvas.width = msg.width
      this.cursorCanvas.height = msg.height
    }

    cursorCtx.putImageData(new ImageData(new Uint8ClampedArray(msg.pixels), msg.width, msg.height), 0, 0)
    this.canvas.style.cursor = `url(${this.cursorCanvas.toDataURL()}) ${msg.hotX} ${msg.hotY}, default`
  }

  /** Paint now, or hold the newest frame for the next paint slot so the last change always shows. */
  private present(frame: VideoFrame) {
    const wait = this.minDrawGapMs - (performance.now() - this.lastDrawAt)

    if (wait <= 0) {
      return this.paint(frame)
    }

    this.heldFrame?.close()
    this.heldFrame = frame
    this.drawTimer ??= setTimeout(() => {
      this.drawTimer = null
      const held = this.heldFrame
      this.heldFrame = null

      if (held) {
        this.paint(held)
      }
    }, wait)
  }

  private paint(frame: VideoFrame) {
    if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
      this.canvas.width = frame.displayWidth
      this.canvas.height = frame.displayHeight
    }

    this.ctx.drawImage(frame, 0, 0)
    frame.close()
    this.lastDrawAt = performance.now()
    this.drawn++

    // Reveal the first picture immediately, without waiting for (or resetting) the one-second FPS sample.
    if (!this.sawFrame) {
      this.sawFrame = true
      this.reportFps()
    }
  }

  private startDecoder(from: StreamLink, msg: Extract<RelayMessage, { type: 'frame' }>) {
    this.resetDecoder()
    if (this.generation && this.generation !== msg.generation) {
      this.blur()
    }
    const gen = (this.generation = msg.generation)
    this.focus()
    this.decoder = new VideoDecoder({
      error: error => {
        this.resetDecoder()
        from.close(4000, `decoder: ${error.message}`.slice(0, 120))
      },
      output: frame => {
        this.present(frame)
        const shown = this.pending.shift()

        if (shown && from.open) {
          from.send(encodeAck(gen, shown.seq, performance.now() - shown.arrived))
        }
      }
    })
    this.decoder.configure({
      codec: h264Codec(msg.data),
      codedHeight: msg.height,
      codedWidth: msg.width,
      hardwareAcceleration: 'prefer-hardware',
      optimizeForLatency: true
    })
    this.retries = 0
  }

  private handleMessage(from: StreamLink, data: ArrayBuffer) {
    if (from !== this.link) {
      return
    }

    let msg: RelayMessage

    try {
      msg = parseMessage(data)
    } catch {
      return from.close(1002, 'bad message')
    }

    if (msg.type === 'clipboard') {
      if (this.focused && msg.generation === this.generation) {
        this.clipboard?.observe('copy')
      }
      return
    }

    if (msg.type === 'cursor') {
      return this.showCursor(msg)
    }

    if (msg.type !== 'frame') {
      return
    }

    if (!this.decoder || msg.generation !== this.generation) {
      if (!msg.keyframe) {
        return
      }

      this.startDecoder(from, msg)
    }

    this.pending.push({ arrived: performance.now(), seq: msg.sequence })
    this.decoder!.decode(
      new EncodedVideoChunk({ data: msg.data, timestamp: msg.timestamp, type: msg.keyframe ? 'key' : 'delta' })
    )
  }

  private handleClose(from: StreamLink, path: string, openedAt: number, code: number) {
    if (from !== this.link) {
      return
    }

    this.link = null
    this.resetDecoder()
    this.generation = 0
    this.blur()

    if (this.disposed) {
      return
    }

    if (this.conn.choiceOnly) {
      return this.onStatus({ kind: 'lost', detail: 'Connection ended. Control was not returned.' })
    }

    if (code === CLOSE_TAKEN) {
      this.onStatus({ kind: 'taken' })

      return this.connect(WATCH_PATH)
    }

    if (code === 1008) {
      return this.onStatus({ kind: 'expired' })
    }

    if (from.kind === 'direct' && performance.now() - openedAt < DIRECT_PROVEN_MS) {
      this.directDown = true

      return this.connect(path)
    }

    if (this.retries >= MAX_RETRIES) {
      // Tries in a row without a picture. A relay that restarted refuses every older grant at the
      // handshake, where a WebSocket can't say why, so a fresh grant comes before giving up.
      return this.onStatus({ kind: 'expired' })
    }

    this.retryTimer = setTimeout(() => this.connect(path), 400 * 2 ** this.retries++)
  }

  private connect(path: string) {
    if (this.disposed) {
      return
    }

    this.sawFrame = false
    this.onStatus({ kind: 'connecting' })
    this.control = path === CONTROL_PATH
    const mine = ++this.attempt
    const openedAt = performance.now()
    const { directUrl, grant, streamUrl } = this.conn

    const viaRelay = () => {
      const link: StreamLink = openRelayLink(streamUrl, grant, path, {
        onClose: code => this.handleClose(link, path, openedAt, code),
        onMessage: data => this.handleMessage(link, data)
      })
      this.link = link
    }

    if (!directUrl || this.directDown || typeof RTCPeerConnection === 'undefined') {
      return viaRelay()
    }

    let direct: null | StreamLink = null
    const early: ArrayBuffer[] = []
    openDirectLink(directUrl, grant, path, {
      onClose: code => direct && this.handleClose(direct, path, openedAt, code),
      onMessage: data => (direct ? this.handleMessage(direct, data) : void early.push(data))
    })
      .then(link => {
        if (this.disposed || mine !== this.attempt) {
          return link.close(1000, 'superseded')
        }

        direct = this.link = link

        for (const data of early.splice(0)) {
          this.handleMessage(link, data)
        }
      })
      .catch((error: unknown) => {
        if (this.disposed || mine !== this.attempt) {
          return
        }

        // A refused grant gets a fresh one: the relay's socket would refuse it too, without saying so.
        if (error instanceof GrantRefusedError) {
          return this.onStatus({ kind: 'expired' })
        }

        this.directDown = true
        viaRelay()
      })
  }

  private point(event: { clientX: number; clientY: number }) {
    const rect = this.canvas.getBoundingClientRect()

    return {
      x: Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)),
      y: Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))
    }
  }

  private readonly onPointerMove = (event: PointerEvent) => {
    if (!this.control) {
      return
    }

    this.moveQueued = this.point(event)
    const wait = MOVE_INTERVAL_MS - (performance.now() - this.lastMoveAt)

    if (wait <= 0) {
      this.flushPointer()
    } else if (!this.moveTimer) {
      this.moveTimer = setTimeout(() => this.flushPointer(), wait)
    }
  }

  private onPointerButton(event: PointerEvent, down: boolean) {
    if (down) {
      this.canvas.focus()
      // A click can move the insertion point while a clipboard transfer is still in flight.
      this.afterPaste = null
    }

    const button = BUTTONS[event.button]

    if (!button || !this.control) {
      return
    }

    if (down) {
      event.preventDefault()
      this.canvas.setPointerCapture(event.pointerId)
    }

    this.flushPointer()
    const bit = 1 << (button - 1)
    this.buttons = down ? this.buttons | bit : this.buttons & ~bit
    this.send({ button, type: down ? 'buttonDown' : 'buttonUp', ...this.point(event) })

    if (!down && this.focused) {
      this.clipboard?.observe('click')
    }
    if (!down && !this.buttons && this.canvas.hasPointerCapture(event.pointerId)) {
      this.canvas.releasePointerCapture(event.pointerId)
    }
  }

  private readonly onWheel = (event: WheelEvent) => {
    if (!this.control) {
      return
    }

    event.preventDefault()

    for (const axis of [0, 1] as const) {
      const steps = wheelSteps(event, axis)

      if (!steps) {
        continue
      }

      if (Math.sign(steps) !== Math.sign(this.wheelRemainder[axis])) {
        this.wheelRemainder[axis] = 0
      }

      this.wheelRemainder[axis] += steps
      const whole = Math.trunc(this.wheelRemainder[axis])

      if (whole) {
        this.wheelRemainder[axis] -= whole
        const delta = Math.max(-1200, Math.min(1200, whole * 120))
        this.send({ axis: axis ? 'horizontal' : 'vertical', delta, type: 'wheel', ...this.point(event) })
      }
    }
  }

  private readonly onKey = (event: KeyboardEvent) => {
    if (!this.focused) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    this.dispatchKey(event)
  }

  private dispatchKey(event: KeyboardEvent) {
    if (this.afterPaste) {
      this.afterPaste.push(event)
      return
    }
    const shortcut = event.type === 'keydown' && !event.altKey && (event.metaKey || event.ctrlKey)
    if (shortcut && event.code === 'KeyV') {
      if (!event.repeat) {
        void this.paste(event.shiftKey)
      }
      return
    }
    this.keyboard.handle(event)
    if (shortcut && (event.code === 'KeyC' || event.code === 'KeyX')) {
      // Ctrl+C can interrupt a terminal and Cmd+Shift+C can inspect a browser element.
      const plainCommand = event.metaKey && !event.ctrlKey && !event.shiftKey
      this.clipboard?.observe(plainCommand ? 'copy' : 'ambiguous')
    }
  }

  private readonly onCopy = (event: Event) => {
    if (!this.focused) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    this.keyboard.copy(event.type === 'cut')
    this.clipboard?.observe('copy')
  }

  private readonly onPaste = (event: ClipboardEvent) => {
    if (!this.focused) {
      return
    }
    event.preventDefault()
    event.stopPropagation()
    if (!this.afterPaste) {
      void this.paste(false, event.clipboardData?.getData('text/plain'))
    }
  }

  private async paste(shift: boolean, text?: string) {
    this.releaseAll()
    // Keep Return and subsequent typing behind the asynchronous POST, never behind frame acks.
    const pending: KeyboardEvent[] = []
    this.afterPaste = pending
    const ready = await this.clipboard?.upload(text)
    if (pending !== this.afterPaste) {
      return
    }
    this.afterPaste = null
    if (ready) {
      this.keyboard.paste(shift)
      for (const event of pending) {
        this.dispatchKey(event)
      }
    }
  }
}
