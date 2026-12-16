/**
 * screen-relay's wire protocol (nsl1), as pc.new speaks it: frames, cursor images and clipboard
 * notices in; input events and frame acks out. Every message is a 20-byte header (magic, version,
 * type, flags, generation, sequence, payload length) and a payload.
 */

export const CLOSE_TAKEN = 4001

const MAGIC = 0x4e534c31
const VERSION = 1
const HEADER_SIZE = 20
const INPUT_SIZE = 16
const MAX_BYTES_IN_FLIGHT = 8388608
const MSG = { frame: 1, ack: 2, input: 3, controlReady: 4, inputResponse: 5, cursor: 6, clipboard: 7 } as const
const INPUT_TYPES = {
  keyDown: 1,
  keyUp: 2,
  pointerMove: 3,
  buttonDown: 4,
  buttonUp: 5,
  wheel: 6,
  releaseAll: 7,
  text: 8
} as const

export type InputEvent = (
  | { button: 1 | 2 | 3; type: 'buttonDown' | 'buttonUp'; x: number; y: number }
  | { codepoint: number; type: 'text' }
  | { key: number; type: 'keyDown' | 'keyUp' }
  | { type: 'pointerMove'; x: number; y: number }
  | { type: 'releaseAll' }
  | { axis: 'horizontal' | 'vertical'; delta: number; type: 'wheel'; x: number; y: number }
) & { buttons?: number; modifiers?: number }

export type RelayMessage =
  | {
      data: Uint8Array
      generation: number
      height: number
      keyframe: boolean
      sequence: number
      timestamp: number
      type: 'frame'
      width: number
    }
  | {
      generation: number
      height: number
      hotX: number
      hotY: number
      pixels: Uint8ClampedArray
      type: 'cursor'
      width: number
    }
  | { generation: number; height: number; type: 'controlReady'; width: number }
  | { generation: number; sequence: number; status: number; type: 'inputResponse' }
  | { generation: number; type: 'clipboard' }

const fail = (what: string) => new Error(`relay protocol: invalid ${what}`)

function int(value: number, min: number, max: number, name: string): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw fail(name)
  }

  return value
}

function coord(value: number, name: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw fail(name)
  }

  return Math.round(value * 65535)
}

function header(type: number, generation: number, sequence: number, size: number): Uint8Array {
  int(generation, 1, 0xffffffff, 'generation')
  int(sequence, 0, 0xffffffff, 'sequence')
  const bytes = new Uint8Array(HEADER_SIZE + size)
  const view = new DataView(bytes.buffer)
  view.setUint32(0, MAGIC)
  view.setUint8(4, VERSION)
  view.setUint8(5, type)
  view.setUint32(8, generation)
  view.setUint32(12, sequence)
  view.setUint32(16, size)

  return bytes
}

function writeInputBody(view: DataView, event: InputEvent) {
  if (
    event.type === 'pointerMove' ||
    event.type === 'buttonDown' ||
    event.type === 'buttonUp' ||
    event.type === 'wheel'
  ) {
    view.setUint16(8, coord(event.x, 'x'))
    view.setUint16(10, coord(event.y, 'y'))
  }

  if (event.type === 'keyDown' || event.type === 'keyUp') {
    view.setUint16(2, int(event.key, 0, 231, 'key'))
  } else if (event.type === 'buttonDown' || event.type === 'buttonUp') {
    view.setUint16(2, int(event.button, 1, 3, 'button'))
  } else if (event.type === 'wheel') {
    const delta = int(event.delta, -1200, 1200, 'wheel delta')

    if (delta % 120) {
      throw fail('wheel delta')
    }

    view.setUint16(2, event.axis === 'horizontal' ? 1 : 0)
    view.setInt32(4, delta)
  } else if (event.type === 'text') {
    const cp = int(event.codepoint, 1, 0x10ffff, 'codepoint')

    if (cp >= 0xd800 && cp <= 0xdfff) {
      throw fail('codepoint')
    }

    view.setInt32(4, cp)
  }
}

export function encodeInput(event: InputEvent, generation: number, sequence: number): Uint8Array {
  const bytes = header(MSG.input, generation, sequence, INPUT_SIZE)
  const view = new DataView(bytes.buffer, HEADER_SIZE, INPUT_SIZE)
  const buttons = int(event.buttons ?? 0, 0, 31, 'buttons')
  const modifiers = int(event.modifiers ?? 0, 0, 255, 'modifiers')

  if ((event.type === 'releaseAll' || event.type === 'text') && (buttons || modifiers)) {
    throw fail('masks')
  }

  view.setUint8(0, INPUT_TYPES[event.type])
  view.setUint16(12, buttons)
  view.setUint16(14, modifiers)
  writeInputBody(view, event)

  return bytes
}

/** Tell the relay a frame was shown, and how long it waited for the decoder (ms). */
export function encodeAck(generation: number, sequence: number, viewerWaitMs: number): Uint8Array {
  const bytes = header(MSG.ack, generation, sequence, 4)
  const micros = Number.isFinite(viewerWaitMs) ? Math.min(0xffffffff, Math.max(0, Math.round(viewerWaitMs * 1000))) : 0
  new DataView(bytes.buffer).setUint32(HEADER_SIZE, micros)

  return bytes
}

/** A checked message header and a view over its payload. */
interface Envelope {
  data: Uint8Array
  flags: number
  generation: number
  sequence: number
  size: number
  view: DataView
}

function parseFrame({ data, flags, generation, sequence, size, view }: Envelope): RelayMessage {
  const width = size >= 13 ? view.getUint16(0) : 0
  const height = size >= 13 ? view.getUint16(2) : 0
  const ts = size >= 13 ? view.getBigUint64(4) : 0n

  if (size < 13 || !sequence || !width || !height || ts > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw fail('frame header')
  }

  const payload = data.subarray(HEADER_SIZE + 12)

  return {
    data: payload,
    generation,
    height,
    keyframe: flags === 1,
    sequence,
    timestamp: Number(ts),
    type: 'frame',
    width
  }
}

function parseCursor({ data, generation, sequence, size, view }: Envelope): RelayMessage {
  if (size < 8 || sequence) {
    throw fail('cursor envelope')
  }

  const width = view.getUint16(0)
  const height = view.getUint16(2)
  const hotX = view.getUint16(4)
  const hotY = view.getUint16(6)
  const hotOk = width && height ? hotX < width && hotY < height : !width && !height && !hotX && !hotY

  if (width > 256 || height > 256 || size !== 8 + width * height * 4 || !hotOk) {
    throw fail('cursor image')
  }

  const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset + HEADER_SIZE + 8, size - 8)

  return { generation, height, hotX, hotY, pixels, type: 'cursor', width }
}

function parseControlReady({ generation, sequence, size, view }: Envelope): RelayMessage {
  if (size !== 4 || sequence || !view.getUint16(0) || !view.getUint16(2)) {
    throw fail('ready message')
  }

  return { generation, height: view.getUint16(2), type: 'controlReady', width: view.getUint16(0) }
}

function parseInputResponse({ generation, sequence, size, view }: Envelope): RelayMessage {
  if (size !== 1 || !sequence || view.getUint8(0) > 2) {
    throw fail('input response')
  }

  return { generation, sequence, status: view.getUint8(0), type: 'inputResponse' }
}

function parseClipboard({ generation, sequence, size }: Envelope): RelayMessage {
  if (size || sequence) {
    throw fail('clipboard notice')
  }

  return { generation, type: 'clipboard' }
}

const PARSERS: Partial<Record<number, (envelope: Envelope) => RelayMessage>> = {
  [MSG.frame]: parseFrame,
  [MSG.cursor]: parseCursor,
  [MSG.controlReady]: parseControlReady,
  [MSG.inputResponse]: parseInputResponse,
  [MSG.clipboard]: parseClipboard
}

function readEnvelope(data: Uint8Array): Envelope & { type: number } {
  if (data.byteLength < HEADER_SIZE || data.byteLength > HEADER_SIZE + 12 + MAX_BYTES_IN_FLIGHT) {
    throw fail('message length')
  }

  const hdr = new DataView(data.buffer, data.byteOffset, data.byteLength)
  const type = hdr.getUint8(5)
  const flags = hdr.getUint16(6)
  const generation = hdr.getUint32(8)
  const size = hdr.getUint32(16)
  const known = hdr.getUint32(0) === MAGIC && hdr.getUint8(4) === VERSION && type >= 1 && type <= 7

  if (!known || flags > (type === MSG.frame ? 1 : 0) || !generation || size !== data.byteLength - HEADER_SIZE) {
    throw fail('message envelope')
  }

  const view = new DataView(data.buffer, data.byteOffset + HEADER_SIZE, size)

  return { data, flags, generation, sequence: hdr.getUint32(12), size, type, view }
}

export function parseMessage(bytes: ArrayBuffer | Uint8Array): RelayMessage {
  const envelope = readEnvelope(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
  const parse = PARSERS[envelope.type]

  if (!parse) {
    throw fail('message type')
  }

  return parse(envelope)
}

/** The WebCodecs codec string for an H.264 keyframe, read from its SPS. */
export function h264Codec(bytes: Uint8Array): string {
  for (let i = 0; i + 7 < bytes.length; i++) {
    const start =
      bytes[i] === 0 && bytes[i + 1] === 0
        ? bytes[i + 2] === 1
          ? i + 3
          : bytes[i + 2] === 0 && bytes[i + 3] === 1
            ? i + 4
            : 0
        : 0

    if (start && start + 3 < bytes.length && (bytes[start] & 31) === 7) {
      const profile = [bytes[start + 1], bytes[start + 2], bytes[start + 3]]

      return `avc1.${profile.map(v => v.toString(16).padStart(2, '0')).join('')}`
    }
  }

  throw fail('keyframe: no SPS')
}

/** USB HID usage ids for `KeyboardEvent.code`, which the relay types on the computer's keyboard. */
export const HID_KEYS: Readonly<Record<string, number>> = (() => {
  const keys: Record<string, number> = {}
  const assign = (first: number, names: string[]) => names.forEach((name, i) => (keys[name] = first + i))

  assign(
    4,
    Array.from({ length: 26 }, (_, i) => `Key${String.fromCharCode(65 + i)}`)
  )
  assign(
    30,
    'Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 Enter Escape Backspace Tab Space Minus Equal BracketLeft BracketRight Backslash'.split(
      ' '
    )
  )
  assign(51, 'Semicolon Quote Backquote Comma Period Slash CapsLock'.split(' '))
  assign(
    58,
    Array.from({ length: 12 }, (_, i) => `F${i + 1}`)
  )
  assign(
    70,
    'PrintScreen ScrollLock Pause Insert Home PageUp Delete End PageDown ArrowRight ArrowLeft ArrowDown ArrowUp NumLock NumpadDivide NumpadMultiply NumpadSubtract NumpadAdd NumpadEnter Numpad1 Numpad2 Numpad3 Numpad4 Numpad5 Numpad6 Numpad7 Numpad8 Numpad9 Numpad0 NumpadDecimal IntlBackslash ContextMenu'.split(
      ' '
    )
  )
  assign(
    104,
    Array.from({ length: 12 }, (_, i) => `F${i + 13}`)
  )
  assign(224, 'ControlLeft ShiftLeft AltLeft MetaLeft ControlRight ShiftRight AltRight MetaRight'.split(' '))

  return Object.freeze(keys)
})()
