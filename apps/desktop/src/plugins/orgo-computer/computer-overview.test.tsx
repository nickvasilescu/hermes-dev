// @vitest-environment jsdom
/**
 * The Overview thumbnail of the shared computer streams only while someone can see it: hiding the
 * window disconnects it, and showing the window again reconnects.
 */

import { act, render } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ComputerOverviewSection } from './computer-overview'

const original = window.hermesDesktop

afterEach(() => {
  window.hermesDesktop = original
  vi.restoreAllMocks()
})

function stubBridge() {
  const connect = vi.fn(() => new Promise<never>(() => {}))
  window.hermesDesktop = {
    ...original,
    orgoStream: { connect, forget: vi.fn(), setInput: vi.fn(), readClipboard: vi.fn(), writeClipboard: vi.fn() }
  } as typeof original

  return connect
}

describe('computer thumbnail in the Overview pane', () => {
  it('disconnects while the window is hidden and reconnects when it is shown', async () => {
    const connect = stubBridge()
    const { container } = render(<ComputerOverviewSection connectionId={null} profile="default" />)
    const page = container.ownerDocument
    const visibility = vi.spyOn(page, 'visibilityState', 'get').mockReturnValue('visible')
    await act(async () => {})

    expect(connect).toHaveBeenCalledTimes(1)

    visibility.mockReturnValue('hidden')
    await act(async () => void page.dispatchEvent(new Event('visibilitychange')))
    expect(connect).toHaveBeenCalledTimes(1)

    visibility.mockReturnValue('visible')
    await act(async () => void page.dispatchEvent(new Event('visibilitychange')))
    expect(connect).toHaveBeenCalledTimes(2)
  })
})
