// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { ComputerGrid } from './computer-grid'
import { $computerTarget, DEFAULT_COMPUTER } from './target'

const original = window.hermesDesktop
const { start, stop, sendKey } = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn(), sendKey: vi.fn() }))
vi.mock('@novnc/novnc', () => ({
  default: class {
    constructor(_host: HTMLElement, url: string) {
      const canvas = _host.ownerDocument.createElement('canvas')
      canvas.tabIndex = 0
      canvas.style.cursor = 'none'
      _host.append(canvas)
      start(url)
    }
    addEventListener(name: string, cb: () => void) {
      if (name === 'connect') {
        cb()
      }
    }
    sendKey = sendKey
    disconnect() {
      stop()
    }
  }
}))
vi.mock('./computer-audio', () => ({ startComputerAudio: vi.fn() }))
vi.mock('./relay-screen', () => ({
  RelayScreen: class {
    dispose() {}
  }
}))
afterEach(() => {
  window.hermesDesktop = original
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})
const linux = {
  computerId: '11111111-1111-1111-1111-111111111111',
  os: 'linux',
  name: 'Worker',
  workspace: 'Studio',
  status: 'running'
}
const mac = { ...linux, computerId: '22222222-2222-2222-2222-222222222222', os: 'macos', name: 'Desk' }
function setup() {
  const list = vi.fn(async () => [linux, mac])
  const screenPassword = vi.fn(async () => 'test+pass')
  const connect = vi.fn(async () => ({ grant: 'grant', streamUrl: 'https://example.test', expiresAt: 0 }))
  window.hermesDesktop = {
    ...original,
    orgoStream: {
      list,
      screenPassword,
      connect,
      forget: vi.fn(),
      setInput: vi.fn(),
      readClipboard: vi.fn(),
      writeClipboard: vi.fn()
    }
  } as typeof original
  return { list, screenPassword, connect }
}
it('opens just the chosen machine fullscreen and releases it on return without redirecting Overview', async () => {
  const { list, screenPassword, connect } = setup()
  const { container } = render(<ComputerGrid />)
  const fullscreen = vi.fn(async () => {})
  Object.defineProperty(container.firstElementChild, 'requestFullscreen', { value: fullscreen })
  const card = await screen.findByRole('button', { name: /macOS.*Desk/ })
  expect(connect).not.toHaveBeenCalled()
  expect(screenPassword).not.toHaveBeenCalled()
  fireEvent.click(card)
  expect(fullscreen).toHaveBeenCalledOnce()
  await waitFor(() =>
    expect(start).toHaveBeenCalledWith(`wss://www.orgo.ai/desktops/${mac.computerId}/ws/websockify?token=test%2Bpass`)
  )
  expect(screenPassword).toHaveBeenCalledWith(mac.computerId)
  expect(connect).not.toHaveBeenCalled()
  list.mockResolvedValueOnce([linux, { ...mac, name: 'New machine' }])
  fireEvent.click(screen.getByRole('button', { name: 'All computers' }))
  expect(stop).toHaveBeenCalledOnce()
  await screen.findByText('New machine')
  fireEvent.click(screen.getByRole('button', { name: /Worker/ }))
  await waitFor(() => expect(connect).toHaveBeenCalledWith(linux.computerId))
  expect($computerTarget.get()).toEqual(DEFAULT_COMPUTER)
})
it('supports retry after a failed lookup and an empty inventory', async () => {
  const { list } = setup()
  list.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([])
  render(<ComputerGrid />)
  await screen.findByRole('alert')
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await screen.findByText(/No computers found/)
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await screen.findByText('Desk')
})
it('loads stills without opening sessions, skips stopped machines and refreshes', async () => {
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private callback: (entries: { isIntersecting: boolean }[]) => void) {}
      observe() {
        this.callback([{ isIntersecting: true }])
      }
      disconnect() {}
    }
  )
  const { list, connect, screenPassword } = setup()
  list.mockResolvedValue([mac, { ...linux, status: 'stopped' }])
  const snapshot = vi.fn(async () => 'data:image/jpeg;base64,/9j/AA==')
  Object.assign(window.hermesDesktop!.orgoStream!, { snapshot })
  const { container } = render(<ComputerGrid />)
  await screen.findByText('Desk')
  await waitFor(() => expect(container.querySelector('img')?.src).toContain('data:image/jpeg'))
  expect(snapshot).toHaveBeenCalledExactlyOnceWith(mac.computerId)
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
  await waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2))
  expect(screenPassword).not.toHaveBeenCalled()
  expect(connect).not.toHaveBeenCalled()
})
it('corrects Mac channels, shows a pointer, and yields shortcuts only during canvas focus', async () => {
  setup()
  const input = window.hermesDesktop!.orgoStream!.setInput
  const { container } = render(<ComputerGrid />)
  fireEvent.click(await screen.findByRole('button', { name: /macOS.*Desk/ }))
  await waitFor(() => expect(container.querySelector('canvas')).toBeTruthy())
  const canvas = container.querySelector('canvas')!
  expect(container.querySelector('feColorMatrix')?.getAttribute('values')).toBe(
    '0 0 1 0 0 0 1 0 0 0 1 0 0 0 0 0 0 0 1 0'
  )
  expect(canvas.style.cursor).toBe('default')
  canvas.focus()
  expect(canvas.hasAttribute('data-remote-screen')).toBe(true)
  expect(input).toHaveBeenCalledWith(expect.stringMatching(/^vnc:/))
  fireEvent.keyDown(canvas, { code: 'MetaLeft', key: 'Meta', metaKey: true })
  fireEvent.keyDown(canvas, { code: 'KeyL', key: 'l', metaKey: true })
  fireEvent.keyUp(canvas, { code: 'MetaLeft', key: 'Meta' })
  expect(sendKey.mock.calls).toEqual([
    [0xffeb, 'MetaLeft', true],
    [0xffeb, 'MetaLeft', false]
  ])
  fireEvent.keyDown(canvas, { code: 'AltLeft', key: 'Alt', altKey: true })
  canvas.blur()
  expect(sendKey).toHaveBeenLastCalledWith(0xffe7, 'AltLeft', false)
  expect(input).toHaveBeenLastCalledWith(null)
  expect(canvas.hasAttribute('data-remote-screen')).toBe(false)
  canvas.focus()
  fireEvent.click(screen.getByRole('button', { name: 'All computers' }))
  expect(input).toHaveBeenLastCalledWith(null)
})
