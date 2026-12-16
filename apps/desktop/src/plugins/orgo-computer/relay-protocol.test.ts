import { describe, expect, it } from 'vitest'

import { encodeAck, encodeInput, h264Codec, HID_KEYS, parseMessage } from './relay-protocol'

function frame({ keyframe = true, payload = [0, 0, 0, 1, 0x67, 0x64, 0x00, 0x2a, 9, 9] } = {}) {
  const body = new Uint8Array(12 + payload.length)
  const view = new DataView(body.buffer)
  view.setUint16(0, 1920)
  view.setUint16(2, 1200)
  view.setBigUint64(4, 123n)
  body.set(payload, 12)
  const bytes = new Uint8Array(20 + body.length)
  const head = new DataView(bytes.buffer)
  head.setUint32(0, 0x4e534c31)
  head.setUint8(4, 1)
  head.setUint8(5, 1)
  head.setUint16(6, keyframe ? 1 : 0)
  head.setUint32(8, 7)
  head.setUint32(12, 3)
  head.setUint32(16, body.length)
  bytes.set(body, 20)

  return bytes
}

describe('relay protocol', () => {
  it('reads a keyframe and the H.264 codec from its SPS', () => {
    const msg = parseMessage(frame())

    expect(msg).toMatchObject({
      generation: 7,
      height: 1200,
      keyframe: true,
      sequence: 3,
      timestamp: 123,
      type: 'frame',
      width: 1920
    })
    expect(h264Codec((msg as { data: Uint8Array }).data)).toBe('avc1.64002a')
  })

  it('rejects a damaged envelope', () => {
    const bad = frame()
    bad[0] = 0

    expect(() => parseMessage(bad)).toThrow(/envelope/)
    expect(() => parseMessage(new Uint8Array(4))).toThrow(/length/)
  })

  it('encodes a click at a scaled point, with the held buttons', () => {
    const bytes = encodeInput({ button: 1, buttons: 1, type: 'buttonDown', x: 0.5, y: 1 }, 7, 0)
    const view = new DataView(bytes.buffer, 20)

    expect(bytes.length).toBe(36)
    expect([view.getUint8(0), view.getUint16(2), view.getUint16(8), view.getUint16(10), view.getUint16(12)]).toEqual([
      4, 1, 32768, 65535, 1
    ])
  })

  it('refuses input the relay would reject', () => {
    expect(() => encodeInput({ axis: 'vertical', delta: 100, type: 'wheel', x: 0, y: 0 }, 1, 0)).toThrow(/wheel/)
    expect(() => encodeInput({ modifiers: 1, type: 'releaseAll' }, 1, 0)).toThrow(/masks/)
    expect(() => encodeInput({ type: 'pointerMove', x: 2, y: 0 }, 1, 0)).toThrow(/x/)
  })

  it('acks a shown frame with its decode wait in microseconds', () => {
    const view = new DataView(encodeAck(7, 3, 1.5).buffer)

    expect([view.getUint8(5), view.getUint32(12), view.getUint32(20)]).toEqual([2, 3, 1500])
  })

  it('maps keys to USB HID usages', () => {
    expect([HID_KEYS.KeyA, HID_KEYS.Enter, HID_KEYS.ControlLeft, HID_KEYS.F13]).toEqual([4, 40, 224, 104])
  })
})
