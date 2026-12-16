// @vitest-environment jsdom
/**
 * A relay that restarts has a new key and refuses every grant from before. The screen must ask for
 * a fresh grant then (status `expired`) instead of retrying the dead one until it gives up.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as LinkModule from './relay-link'
import { GrantRefusedError, openDirectLink, openRelayLink } from './relay-link'
import * as protocol from './relay-protocol'
import { RelayScreen, type ScreenConnection, type ScreenStatus } from './relay-screen'

vi.mock('./relay-link', async importOriginal => ({
  ...(await importOriginal<typeof LinkModule>()),
  openDirectLink: vi.fn(),
  openRelayLink: vi.fn()
}))

const conn = { directUrl: 'https://direct.example', grant: 'g'.repeat(64), streamUrl: 'https://stream.example' }

function watchScreen(connection: ScreenConnection = conn) {
  const statuses: ScreenStatus[] = []
  const screen = new RelayScreen(document.createElement('canvas'), connection, status => statuses.push(status), {
    watch: true
  })

  return { screen, statuses }
}

beforeEach(() => {
  vi.stubGlobal('VideoDecoder', class {})
  vi.stubGlobal('EncodedVideoChunk', class {})
  vi.stubGlobal('RTCPeerConnection', class {})
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.mocked(openDirectLink).mockReset()
  vi.mocked(openRelayLink).mockReset()
})

function controlScreen(watch = false) {
  const send = vi.fn<(bytes: Uint8Array) => void>()
  vi.mocked(openRelayLink).mockReturnValue({ close: vi.fn(), kind: 'relay', open: true, send })
  vi.stubGlobal(
    'VideoDecoder',
    class {
      close() {}
      configure() {}
      decode() {}
    }
  )
  vi.spyOn(protocol, 'parseMessage').mockReturnValue({
    data: new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x2a]),
    generation: 1,
    height: 1200,
    keyframe: true,
    sequence: 1,
    timestamp: 0,
    type: 'frame',
    width: 1920
  })
  const canvas = document.createElement('canvas')
  canvas.tabIndex = 0
  document.body.append(canvas)
  const screen = new RelayScreen(canvas, { ...conn, directUrl: undefined }, () => {}, { watch })
  canvas.focus()
  const link = vi.mocked(openRelayLink).mock.calls.at(-1)![3]
  link.onMessage(new ArrayBuffer(0))
  const key = (code: string, mods: KeyboardEventInit = {}, type = 'keydown') =>
    canvas.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, code, ...mods }))
  const inputs = () => send.mock.calls.map(([bytes]) => [bytes[20], bytes[23], bytes[35]])
  const dispose = () => {
    screen.dispose()
    canvas.remove()
  }
  return { canvas, dispose, inputs, key, link, send }
}

it('sends actual Linux modifier presses for Mac shortcuts even on focus mid-chord, then releases them', () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
  const { canvas, key, inputs, dispose } = controlScreen()
  const { ControlLeft, Digit1, KeyT, KeyA } = protocol.HID_KEYS
  expect(key('Digit1', { metaKey: true })).toBe(false)
  key('KeyT', { metaKey: true })
  key('MetaLeft', {}, 'keyup')
  key('KeyA')
  canvas.blur()
  expect(inputs()).toEqual([
    [1, ControlLeft, 1],
    [1, Digit1, 1],
    [2, Digit1, 1],
    [1, KeyT, 1],
    [2, KeyT, 1],
    [2, ControlLeft, 0],
    [1, KeyA, 0],
    [7, 0, 0]
  ])
  dispose()
})

it.each([
  ['BracketLeft', { metaKey: true }, 'ArrowLeft', 4],
  ['BracketRight', { metaKey: true, shiftKey: true }, 'PageDown', 1],
  ['ArrowLeft', { metaKey: true, altKey: true }, 'PageUp', 1],
  ['ArrowLeft', { metaKey: true, shiftKey: true }, 'Home', 2],
  ['ArrowDown', { metaKey: true }, 'End', 1],
  ['ArrowRight', { altKey: true }, 'ArrowRight', 1],
  ['Backspace', { altKey: true }, 'Backspace', 1],
  ['KeyI', { metaKey: true, altKey: true }, 'KeyI', 3]
] as const)('translates the Mac %s chord and restores unmodified typing', (code, mods, remote, mask) => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
  const { key, inputs, dispose } = controlScreen()
  key(code, mods)
  key(code, {}, 'keyup')
  key('KeyQ')
  const presses = inputs().filter(([type, key]) => type === 1 && key < 224)
  expect(presses).toEqual([
    [1, protocol.HID_KEYS[remote], mask],
    [1, protocol.HID_KEYS.KeyQ, 0]
  ])
  dispose()
})

it('types a Mac Option symbol instead of delivering an Alt shortcut to Linux', () => {
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
  const { key, send, dispose } = controlScreen()
  key('Digit2', { altKey: true, key: '™' })
  key('Digit2', { altKey: true, key: '™' }, 'keyup')
  key('AltLeft', {}, 'keyup')
  const bytes = send.mock.calls[0][0]
  expect(bytes[20]).toBe(8)
  expect(new DataView(bytes.buffer, bytes.byteOffset).getInt32(24)).toBe('™'.codePointAt(0))
  dispose()
})

function desktops() {
  const local = { readClipboard: vi.fn(async () => 'from Mac'), writeClipboard: vi.fn(async (_text: string) => true) }
  const remote = {
    setInput: vi.fn(),
    readClipboard: vi.fn(async () => 'old remote'),
    writeClipboard: vi.fn(async (_grant: string, _text: string) => {})
  }
  vi.stubGlobal('hermesDesktop', { ...local, orgoStream: remote })
  vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel')
  return { local, remote }
}

it('claims shortcuts only while focused and in control, including a takeover on the same canvas', async () => {
  const { local, remote } = desktops()
  const { canvas, dispose, link } = controlScreen()
  expect(canvas.hasAttribute('data-remote-screen')).toBe(true)
  expect(remote.setInput).toHaveBeenLastCalledWith(conn.grant)
  window.dispatchEvent(new Event('blur'))
  expect(remote.setInput).toHaveBeenLastCalledWith(null)
  window.dispatchEvent(new Event('focus'))
  expect(remote.setInput).toHaveBeenLastCalledWith(conn.grant)
  link.onClose(protocol.CLOSE_TAKEN, '')
  expect(remote.setInput).toHaveBeenLastCalledWith(null)
  expect(canvas.hasAttribute('data-remote-screen')).toBe(false)
  const watcher = vi.mocked(openRelayLink).mock.calls.at(-1)![3]
  vi.mocked(protocol.parseMessage).mockReturnValue({ generation: 1, type: 'clipboard' })
  watcher.onMessage(new ArrayBuffer(0))
  dispose()
  remote.readClipboard.mockClear()
  const preview = controlScreen(true)
  vi.mocked(protocol.parseMessage).mockReturnValue({ generation: 1, type: 'clipboard' })
  preview.link.onMessage(new ArrayBuffer(0))
  await Promise.resolve()
  expect(remote.readClipboard).not.toHaveBeenCalled()
  expect(local.writeClipboard).not.toHaveBeenCalled()
  expect(local.readClipboard).not.toHaveBeenCalled()
  preview.dispose()
})

it('copies and cuts from the granted stream without waiting for clipboard notices, never importing an old selection on focus', async () => {
  vi.useFakeTimers()
  const { local, remote } = desktops()
  const { key, inputs, dispose } = controlScreen()
  await vi.advanceTimersByTimeAsync(500)
  expect(local.writeClipboard).not.toHaveBeenCalled()
  for (const code of ['KeyC', 'KeyX']) {
    key(code, { metaKey: true })
    key('MetaLeft', {}, 'keyup')
    await vi.advanceTimersByTimeAsync(110)
    remote.readClipboard.mockResolvedValue(`Linux 🦊 ${code}`)
    await vi.advanceTimersByTimeAsync(950)
    expect(local.writeClipboard).toHaveBeenLastCalledWith(`Linux 🦊 ${code}`)
    expect(inputs()).toContainEqual([1, protocol.HID_KEYS[code], 1])
  }
  expect(local.writeClipboard).toHaveBeenCalledTimes(2)
  expect(remote.writeClipboard).not.toHaveBeenCalled()
  dispose()
})

it('copies the same remote text again after a local copy, but never on an ordinary click', async () => {
  vi.useFakeTimers()
  const { local } = desktops()
  const { canvas, key, dispose } = controlScreen()
  canvas.hasPointerCapture = () => false
  canvas.dispatchEvent(new MouseEvent('pointerup', { button: 0 }))
  await vi.advanceTimersByTimeAsync(1000)
  expect(local.writeClipboard).not.toHaveBeenCalled()
  key('KeyC', { metaKey: true })
  await vi.advanceTimersByTimeAsync(1000)
  expect(local.writeClipboard).toHaveBeenCalledWith('old remote')
  dispose()
})

it.each([{ ctrlKey: true }, { metaKey: true, shiftKey: true }])(
  'leaves the Mac clipboard alone for interrupt and inspect shortcuts (%o)',
  async mods => {
    vi.useFakeTimers()
    const { local } = desktops()
    const { key, dispose } = controlScreen()
    key('KeyC', mods)
    await vi.advanceTimersByTimeAsync(1000)
    expect(local.writeClipboard).not.toHaveBeenCalled()
    dispose()
  }
)

it.each(['shortcut', 'button', 'native'])('keeps a quick %s copy → click → paste in order', async gesture => {
  vi.useFakeTimers()
  const { local, remote } = desktops()
  let mac = 'not the selection'
  local.readClipboard.mockImplementation(async () => mac)
  local.writeClipboard.mockImplementation(async text => {
    mac = text
    return true
  })
  const { canvas, key, dispose } = controlScreen()
  canvas.hasPointerCapture = () => false
  if (gesture !== 'button') {
    key('KeyC', { metaKey: true })
  }
  remote.readClipboard.mockResolvedValue('fresh selection')
  canvas.dispatchEvent(new MouseEvent('pointerup', { button: 0 }))
  if (gesture === 'native') {
    const snapshot = mac
    const event = new Event('paste', { bubbles: true, cancelable: true })
    canvas.dispatchEvent(Object.assign(event, { clipboardData: { getData: () => snapshot } }))
  } else {
    key('KeyV', { metaKey: true })
  }
  await vi.advanceTimersByTimeAsync(1000)
  expect(mac).toBe('fresh selection')
  expect(remote.writeClipboard.mock.calls).toEqual([[conn.grant, mac]])
  dispose()
})

it('discards a late clipboard read if the controller lost focus', async () => {
  vi.useFakeTimers()
  const { local, remote } = desktops()
  const { canvas, key, dispose } = controlScreen()
  const pending = Promise.withResolvers<string>()
  remote.readClipboard.mockReturnValue(pending.promise)
  key('KeyC', { metaKey: true })
  await vi.advanceTimersByTimeAsync(100)
  canvas.blur()
  pending.resolve('too late')
  await vi.advanceTimersByTimeAsync(1000)
  expect(local.writeClipboard).not.toHaveBeenCalled()
  dispose()
})

it('forwards Copy and Cut when macOS delivers an edit command rather than a keydown', async () => {
  vi.useFakeTimers()
  const { local, remote } = desktops()
  const { canvas, inputs, dispose } = controlScreen()
  for (const action of ['copy', 'cut']) {
    remote.readClipboard.mockResolvedValue(`text for ${action}`)
    expect(canvas.dispatchEvent(new Event(action, { bubbles: true, cancelable: true }))).toBe(false)
    await vi.advanceTimersByTimeAsync(500)
    expect(local.writeClipboard).toHaveBeenLastCalledWith(`text for ${action}`)
  }
  expect(inputs()).toContainEqual([1, protocol.HID_KEYS.KeyC, 1])
  expect(inputs()).toContainEqual([1, protocol.HID_KEYS.KeyX, 1])
  dispose()
})

it('uploads the whole local clipboard once before Ctrl+V and keeps a quick Return after it', async () => {
  vi.useFakeTimers()
  const { local, remote } = desktops()
  const text = 'λ😀'.repeat(1300) + '\r\nsecond line'
  local.readClipboard.mockResolvedValue(text)
  let done!: () => void
  remote.writeClipboard.mockImplementation(
    () =>
      new Promise<void>(resolve => {
        done = resolve
      })
  )
  const { key, inputs, dispose } = controlScreen()
  key('MetaLeft', { metaKey: true })
  expect(key('KeyV', { metaKey: true })).toBe(false)
  key('MetaLeft', {}, 'keyup')
  key('Enter')
  key('Enter', {}, 'keyup')
  await vi.advanceTimersByTimeAsync(1)
  expect(remote.writeClipboard).toHaveBeenCalledWith(conn.grant, text.replace('\r\n', '\n'))
  expect(inputs().every(([type, key]) => type === 7 || key >= 224)).toBe(true)
  done()
  await vi.advanceTimersByTimeAsync(1)
  expect(inputs().filter(([type, key]) => type !== 7 && key < 224)).toEqual([
    [1, protocol.HID_KEYS.KeyV, 1],
    [2, protocol.HID_KEYS.KeyV, 1],
    [1, protocol.HID_KEYS.Enter, 0],
    [2, protocol.HID_KEYS.Enter, 0]
  ])
  expect(inputs().at(-1)?.[2]).toBe(0)
  expect(local.readClipboard).toHaveBeenCalledTimes(1)
  dispose()
})

it('announces live on the first paint without waiting for the FPS timer or reporting on every frame', () => {
  vi.useFakeTimers()
  const drawImage = vi.fn()
  vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue({
    drawImage
  } as unknown as CanvasRenderingContext2D)
  vi.mocked(openRelayLink).mockReturnValue({ close: vi.fn(), kind: 'relay', open: true, send: vi.fn() })
  vi.spyOn(protocol, 'parseMessage').mockReturnValue({
    data: new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0, 0x2a]),
    generation: 1,
    height: 1200,
    keyframe: true,
    sequence: 1,
    timestamp: 0,
    type: 'frame',
    width: 1920
  })
  let output!: VideoFrameOutputCallback
  vi.stubGlobal(
    'VideoDecoder',
    class {
      constructor(init: VideoDecoderInit) {
        output = init.output
      }
      close() {}
      configure() {}
      decode() {}
    }
  )
  const { screen, statuses } = watchScreen({ ...conn, directUrl: undefined })
  vi.mocked(openRelayLink).mock.calls[0][3].onMessage(new ArrayBuffer(0))
  expect(statuses.at(-1)?.kind).toBe('connecting')

  const frame = { close: vi.fn(), displayHeight: 1200, displayWidth: 1920 } as unknown as VideoFrame
  output(frame)
  expect(drawImage).toHaveBeenCalledTimes(1)
  expect(statuses.at(-1)?.kind).toBe('live')
  output(frame)
  expect(statuses.filter(status => status.kind === 'live')).toHaveLength(1)
  vi.advanceTimersByTime(1000)
  expect(statuses.at(-1)).toMatchObject({ fps: 2, kind: 'live' })
  screen.dispose()
})

describe('a viewer grant the relay no longer honours', () => {
  it('asks for a fresh grant when the direct signaller refuses it, without trying the relay with it', async () => {
    vi.mocked(openDirectLink).mockRejectedValue(new GrantRefusedError('engine refused (401)'))
    const { screen, statuses } = watchScreen()
    await vi.waitFor(() => expect(statuses.at(-1)).toEqual({ kind: 'expired' }))

    expect(openRelayLink).not.toHaveBeenCalled()
    screen.dispose()
  })

  it('asks for a fresh grant once the relay socket keeps closing before a single frame', async () => {
    vi.useFakeTimers()
    // The relay's socket refuses a dead grant at the handshake, where the browser only sees 1006.
    vi.mocked(openRelayLink).mockImplementation((_origin, _grant, _path, handlers) => {
      queueMicrotask(() => handlers.onClose(1006, ''))

      return { close: vi.fn(), kind: 'relay', open: false, send: vi.fn() }
    })
    const { screen, statuses } = watchScreen({ ...conn, directUrl: undefined })
    // Five retries back off 0.4 + 0.8 + 1.6 + 3.2 + 6.4 s.
    await vi.advanceTimersByTimeAsync(30_000)

    expect(statuses.at(-1)).toEqual({ kind: 'expired' })
    expect(statuses.some(status => status.kind === 'lost')).toBe(false)
    screen.dispose()
  })
})
