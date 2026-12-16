// @vitest-environment jsdom
/**
 * A screen that reports its grant dead (`expired`) gets one fresh grant from the app process. If the
 * fresh grant never brings a picture either, the view gives up instead of minting a pass per retry
 * (the relay caps outstanding passes and restarts when full, which drops every viewer).
 */

import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { type Bridge, useLiveCanvas, type View } from './live-canvas'
import type { ScreenStatus } from './relay-screen'

const screens: ((status: ScreenStatus) => void)[] = []

vi.mock('./relay-screen', () => ({
  RelayScreen: class {
    constructor(_canvas: unknown, _conn: unknown, onStatus: (status: ScreenStatus) => void) {
      screens.push(onStatus)
    }

    dispose() {}
  }
}))

const live: ScreenStatus = { control: false, fps: 5, height: 1200, kind: 'live', transport: 'direct', width: 1920 }

afterEach(() => {
  screens.length = 0
})

async function mountView() {
  const conn = { expiresAt: Date.now() + 3_600_000, grant: 'g', streamUrl: 'https://stream.example' }
  const connect = vi.fn(async () => conn)
  const forget = vi.fn(async () => {})
  const views: View[] = []
  const onView = (view: View) => void views.push(view)
  const link = { connect, forget } as unknown as Bridge
  const { result } = renderHook(() =>
    useLiveCanvas({ canvasClassName: '', computerId: 'pc-1', link, onView, watch: true })
  )
  await act(async () => result.current.host(document.createElement('div')))

  return { connect, forget, views }
}

const report = (status: ScreenStatus) => act(async () => screens.at(-1)?.(status))

describe('renewing a dead viewer grant', () => {
  it('forgets the dead grant and reconnects with a fresh one', async () => {
    const { connect, forget } = await mountView()
    expect(connect).toHaveBeenCalledTimes(1)

    await report({ kind: 'expired' })

    expect(forget).toHaveBeenCalledWith('pc-1', 'g')
    expect(connect).toHaveBeenCalledTimes(2)
    expect(screens).toHaveLength(2)
  })

  it('gives up when the fresh grant fails too, and renews again after the screen was live', async () => {
    const { connect, forget, views } = await mountView()

    await report({ kind: 'expired' })
    await report({ kind: 'expired' })

    expect(forget).toHaveBeenCalledTimes(1)
    expect(connect).toHaveBeenCalledTimes(2)
    expect(views.at(-1)?.kind).toBe('lost')

    await report(live)
    await report({ kind: 'expired' })

    expect(forget).toHaveBeenCalledTimes(2)
    expect(connect).toHaveBeenCalledTimes(3)
  })
})
