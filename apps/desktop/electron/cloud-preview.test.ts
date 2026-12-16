import { EventEmitter } from 'node:events'

import type { BrowserWindow } from 'electron'
import { beforeEach, expect, it, vi } from 'vitest'

import { registerPreviewGuestIpc } from './preview-guest-ipc'

const host = vi.hoisted(() => ({
  handle: vi.fn(),
  fromPartition: vi.fn(),
  fromWebContents: vi.fn(),
  create: vi.fn()
}))

vi.mock('electron', () => ({
  BrowserWindow: class {
    static fromWebContents = host.fromWebContents
    constructor(options: unknown) {
      return host.create(options)
    }
  },
  ipcMain: { handle: host.handle, on: vi.fn() },
  session: { fromPartition: host.fromPartition },
  webContents: {}
}))

const signed = 'https://preview.example/?ticket=sample%2Bvalue'
const appEntry = () => ({ devServer: 'http://localhost:5174', rendererIndexes: [] })

beforeEach(() => {
  vi.resetAllMocks()
})

function setup() {
  const senderFrame = { url: 'http://localhost:5174/#/chat', isDestroyed: () => false, detached: false }
  const sender = { mainFrame: senderFrame, isDestroyed: () => false }
  const owner = Object.assign(new EventEmitter(), { webContents: sender, isDestroyed: () => false })
  host.fromWebContents.mockReturnValue(owner)
  const isChatWindow = vi.fn((win: BrowserWindow) => win === (owner as unknown as BrowserWindow))
  registerPreviewGuestIpc(() => vi.fn(), appEntry, isChatWindow)
  const handler = host.handle.mock.calls.findLast(([name]) => name === 'hermes:openCloudPreview')?.[1]
  expect(handler).toBeTypeOf('function')

  return { event: { sender, senderFrame }, handler, isChatWindow, owner }
}

function preview() {
  const jar = Object.assign(new EventEmitter(), {
    fetch: vi.fn(async (_url: string, _options: RequestInit) => new Response('preview document')),
    clearData: vi.fn(async () => undefined),
    protocol: { handle: vi.fn(), unhandle: vi.fn() },
    webRequest: { onBeforeRequest: vi.fn() },
    setPermissionCheckHandler: vi.fn(),
    setPermissionRequestHandler: vi.fn(),
    setDevicePermissionHandler: vi.fn(),
    setDisplayMediaRequestHandler: vi.fn()
  })
  const contents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() })
  let destroyed = false
  const win = Object.assign(new EventEmitter(), {
    webContents: contents,
    show: vi.fn(),
    isDestroyed: () => destroyed,
    destroy: vi.fn(() => {
      destroyed = true
      win.emit('closed')
    }),
    loadURL: vi.fn(async (url: string) => {
      const serve = jar.protocol.handle.mock.calls.find(([scheme]) => scheme === 'https')?.[1]
      const response: Response = await serve(new Request(url))
      expect(await response.text()).toBe('preview document')
    })
  })
  host.fromPartition.mockReturnValueOnce(jar)
  host.create.mockReturnValueOnce(win)

  return { jar, contents, win }
}

it('refuses subframes, guests, non-chat windows and foreign documents before allocating a session', async () => {
  const { event, handler, isChatWindow } = setup()
  const { sender, senderFrame } = event
  for (const untrusted of [
    { sender, senderFrame: null },
    { sender, senderFrame: { ...senderFrame } },
    { sender: { ...sender }, senderFrame }
  ]) {
    await expect(handler(untrusted, signed)).resolves.toBe(false)
  }
  isChatWindow.mockReturnValueOnce(false)
  await expect(handler(event, signed)).resolves.toBe(false)
  senderFrame.detached = true
  await expect(handler(event, signed)).resolves.toBe(false)
  senderFrame.detached = false
  senderFrame.url = 'https://preview.example/'
  await expect(handler(event, signed)).resolves.toBe(false)
  expect(host.fromPartition).not.toHaveBeenCalled()
  expect(host.create).not.toHaveBeenCalled()
})

it('admits only absolute HTTPS capabilities without userinfo, ambiguous authorities or local hosts', async () => {
  const { event, handler } = setup()
  for (const value of [
    null,
    [signed],
    'file:///tmp/page?ticket=sample',
    'http://preview.example/?ticket=sample',
    'https:preview.example/?ticket=sample',
    'https:///preview.example/?ticket=sample',
    'https://u:p@preview.example/?ticket=sample',
    'https://@preview.example/?ticket=sample',
    'https://preview.example\\@other.example/?ticket=sample',
    'https://preview.example:99999/?ticket=sample',
    'https://preview.example/',
    'https://127.1/?ticket=sample',
    'https://[::1]/?ticket=sample',
    'https://localhost/?ticket=sample',
    `${signed}\n`,
    `${signed}#fragment`
  ]) {
    await expect(handler(event, value)).resolves.toBe(false)
  }
  expect(host.fromPartition).not.toHaveBeenCalled()
  expect(host.create).not.toHaveBeenCalled()
})

it('redeems once per window without putting the signed query into navigation, guest history or preload', async () => {
  const { event, handler } = setup()
  for (const url of [signed, 'https://other.example:8443/app?signature=abc']) {
    const { jar, win } = preview()
    await expect(handler(event, url)).resolves.toBe(true)
    expect(jar.fetch).toHaveBeenCalledExactlyOnceWith(
      url,
      expect.objectContaining({ credentials: 'include', referrerPolicy: 'no-referrer' })
    )
    const target = new URL(url)
    expect(win.loadURL.mock.calls).toEqual([[target.origin + target.pathname]])
    expect(jar.protocol.unhandle).toHaveBeenCalledWith('https')
    const options = host.create.mock.lastCall![0]
    expect(options.show).toBe(false)
    expect(options.webPreferences.session).toBe(jar)
    expect(options.webPreferences).toMatchObject({
      sandbox: true,
      contextIsolation: true,
      webSecurity: true,
      nodeIntegration: false,
      webviewTag: false,
      devTools: false,
      disableDialogs: true
    })
    expect(options.webPreferences.preload).toBeUndefined()
    expect(win.show).toHaveBeenCalledOnce()
    win.destroy()
    expect(jar.webRequest.onBeforeRequest).toHaveBeenLastCalledWith(null)
    expect(jar.clearData).toHaveBeenCalledOnce()
  }
  const names = host.fromPartition.mock.calls.map(([name, options]) => {
    expect(name).toBeTruthy()
    expect(name).not.toMatch(/^persist:|ticket|signature|example/)
    expect(options).toEqual({ cache: false })

    return name
  })
  expect(new Set(names).size).toBe(2)
})

it('denies permissions, device access, downloads, popups and page-controlled window titles', async () => {
  const { event, handler, owner } = setup()
  const { jar, contents, win } = preview()
  await expect(handler(event, signed)).resolves.toBe(true)
  expect(jar.setPermissionCheckHandler).toHaveBeenCalledOnce()
  expect(jar.setPermissionCheckHandler.mock.calls[0][0](contents, 'media')).toBe(false)
  const reply = vi.fn()
  jar.setPermissionRequestHandler.mock.calls[0][0](contents, 'openExternal', reply, {})
  expect(reply).toHaveBeenCalledWith(false)
  expect(jar.setDevicePermissionHandler.mock.calls[0][0]({})).toBe(false)
  jar.setDisplayMediaRequestHandler.mock.calls[0][0]({}, reply)
  expect(reply).toHaveBeenLastCalledWith(null)
  const preventDefault = vi.fn()
  jar.emit('will-download', { preventDefault })
  win.emit('page-title-updated', { preventDefault }, signed)
  contents.emit('will-prevent-unload', { preventDefault })
  expect(preventDefault).toHaveBeenCalledTimes(3)
  expect(contents.setWindowOpenHandler.mock.calls[0][0]({ url: signed })).toEqual({ action: 'deny' })
  owner.emit('closed')
  expect(win.isDestroyed()).toBe(true)
  expect(jar.clearData).toHaveBeenCalledOnce()
})

it('pins the ticket exchange, renderer navigations and HTTP redirects to the original HTTPS origin', async () => {
  const { event, handler } = setup()
  const { jar, contents, win } = preview()
  const pending = Promise.withResolvers<Response>()
  jar.fetch.mockReturnValueOnce(pending.promise)
  const opening = handler(event, signed)
  const blocked = [
    'https://preview.example.attacker.example/',
    'https://preview.example:8443/',
    'https://user@preview.example/',
    'http://preview.example/',
    'blob:https://preview.example/id',
    'file:///etc/hosts',
    'mailto:person@example.com',
    'invalid'
  ]
  const landing = 'https://preview.example/app/'
  expect(jar.webRequest.onBeforeRequest).toHaveBeenCalledOnce()
  function cancelled(url: string, resourceType: string) {
    const done = vi.fn()
    jar.webRequest.onBeforeRequest.mock.lastCall![0]({ url, resourceType }, done)

    return done.mock.calls[0][0].cancel
  }
  for (const url of blocked) {
    expect(cancelled(url, 'other')).toBe(true)
  }
  expect(cancelled(landing, 'other')).toBe(false)
  pending.resolve(new Response('preview document'))
  await expect(opening).resolves.toBe(true)
  expect(win.loadURL).toHaveBeenCalledWith(landing)
  expect(cancelled('https://assets.example/script.js', 'script')).toBe(false)
  for (const url of blocked) {
    expect(cancelled(url, 'mainFrame')).toBe(true)
  }
  for (const name of ['will-navigate', 'will-redirect']) {
    const preventDefault = vi.fn()
    contents.emit(name, { isMainFrame: true, url: landing, preventDefault })
    expect(preventDefault).not.toHaveBeenCalled()
    for (const url of blocked) {
      contents.emit(name, { isMainFrame: true, url, preventDefault })
    }
    expect(preventDefault).toHaveBeenCalledTimes(blocked.length)
  }
  contents.emit('render-process-gone')
  expect(win.isDestroyed()).toBe(true)
  expect(jar.clearData).toHaveBeenCalledOnce()
})

it('never shows failed pages or sends a URL-bearing exception through IPC and tears down on failure', async () => {
  const { handler, event, owner } = setup()
  for (const failure of ['network', 'expired', 'load']) {
    const { jar, win } = preview()
    if (failure === 'network') {
      jar.fetch.mockRejectedValueOnce(new Error(signed))
    } else if (failure === 'expired') {
      jar.fetch.mockResolvedValueOnce(new Response(signed, { status: 403 }))
    } else {
      win.loadURL.mockRejectedValueOnce(new Error(signed))
    }
    await expect(handler(event, signed)).resolves.toBe(false)
    expect(win.show).not.toHaveBeenCalled()
    expect(win.isDestroyed()).toBe(true)
    expect(owner.listenerCount('closed')).toBe(0)
    expect(jar.clearData).toHaveBeenCalledOnce()
    if (failure === 'load') {
      expect(jar.protocol.unhandle).toHaveBeenCalledWith('https')
    } else {
      expect(win.loadURL).not.toHaveBeenCalled()
    }
  }
})

it('cancels a pending ticket when the owner closes or the hidden window times out', async () => {
  vi.useFakeTimers()
  try {
    for (const cause of ['close', 'timeout']) {
      const { handler, event, owner } = setup()
      const { jar, win } = preview()
      jar.fetch.mockImplementationOnce((_url, { signal }) => {
        return new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error(signed))))
      })
      const opening = handler(event, signed)
      const signal = jar.fetch.mock.calls[0][1].signal
      expect(signal).toBeDefined()
      if (cause === 'close') {
        owner.emit('closed')
      } else {
        vi.advanceTimersByTime(60_000)
      }
      expect(signal?.aborted).toBe(true)
      await expect(opening).resolves.toBe(false)
      expect(win.show).not.toHaveBeenCalled()
      expect(jar.clearData).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    }
  } finally {
    vi.useRealTimers()
  }
})
