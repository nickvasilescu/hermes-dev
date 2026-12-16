import { randomUUID } from 'node:crypto'

import { BrowserWindow, type Session, session } from 'electron'

import { literalTitleBlockReason } from './link-title-guard'
import { denyAllPermissions, installSessionPermissionPolicy } from './session-permission-policy'
import { createWindowOpenHandler } from './window-open-policy'

const PREVIEW_LOAD_TIMEOUT_MS = 30_000

// WHATWG normalizes e.g. empty userinfo, missing slashes and backslashes away.
// The issuer owns signature and expiry; main enforces the transport.
function httpsTarget(raw: unknown): URL | null {
  if (typeof raw !== 'string' || !/^https:\/\/[^/?#@]+(?:[/?#]|$)/i.test(raw) || /[\\\s\p{Cc}]/u.test(raw)) {
    return null
  }
  const url = URL.parse(raw)

  return url?.protocol === 'https:' && !url.username && !url.password ? url : null
}

function cloudPreviewTarget(raw: unknown): URL | null {
  const url = httpsTarget(raw)

  return url?.search && !url.href.includes('#') && !literalTitleBlockReason(url.hostname) ? url : null
}

function guardPreview(win: BrowserWindow, jar: Session, origin: string): void {
  installSessionPermissionPolicy(jar, denyAllPermissions)
  jar.setDevicePermissionHandler(() => false)
  jar.setDisplayMediaRequestHandler((_request, reply) => reply(null))
  jar.on('will-download', event => event.preventDefault())
  win.on('page-title-updated', event => event.preventDefault())
  const contents = win.webContents
  contents.setWindowOpenHandler(createWindowOpenHandler())
  contents.on('will-prevent-unload', event => event.preventDefault())
  const stayOnOrigin = (event: Electron.Event<{ url: string; isMainFrame: boolean }>) => {
    if (event.isMainFrame !== false && httpsTarget(event.url)?.origin !== origin) {
      event.preventDefault()
    }
  }
  contents.on('will-navigate', stayOnOrigin)
  contents.on('will-redirect', stayOnOrigin)
}

// A failed loadURL can put the URL in Electron's own diagnostics, before our
// catch runs. Redeem in the isolated jar instead. Hand the first document to
// Chromium once at its clean URL, never the capability (including as Referer).
async function loadPrivateDocument(
  win: BrowserWindow,
  jar: Session,
  target: URL,
  signal: AbortSignal
): Promise<boolean> {
  const { origin } = target
  let entry = origin + target.pathname
  // Session.fetch redirects don't visit will-redirect, and Electron's Response.url
  // is unreliable. Pin every hop and take the clean landing path from the request.
  let exchanging = true
  jar.webRequest.onBeforeRequest(({ resourceType, url }, done) => {
    if (!exchanging && resourceType !== 'mainFrame') {
      return done({ cancel: false })
    }
    const next = httpsTarget(url)
    if (exchanging && next?.origin === origin) {
      entry = origin + next.pathname
    }
    done({ cancel: next?.origin !== origin })
  })
  const response = await jar.fetch(target.href, {
    credentials: 'include',
    cache: 'no-store',
    referrerPolicy: 'no-referrer',
    signal
  })
  exchanging = false
  if (!response.ok || win.isDestroyed()) {
    return false
  }
  let served = false
  jar.protocol.handle('https', request => {
    if (served || request.url !== entry) {
      return Response.error()
    }
    served = true
    jar.protocol.unhandle('https')

    return response
  })
  try {
    await win.loadURL(entry)

    return served
  } finally {
    if (!served) {
      jar.protocol.unhandle('https')
    }
  }
}

export async function openCloudPreview(owner: BrowserWindow, raw: unknown): Promise<boolean> {
  const target = cloudPreviewTarget(raw)
  if (!target) {
    return false
  }
  const jar = session.fromPartition(`cloud-preview-${randomUUID()}`, { cache: false })
  const win = new BrowserWindow({
    show: false,
    title: 'Cloud preview',
    autoHideMenuBar: true,
    width: 1120,
    height: 800,
    webPreferences: {
      session: jar,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      webviewTag: false,
      navigateOnDragDrop: false,
      devTools: false,
      disableDialogs: true,
      spellcheck: false
    }
  })
  const destroy = () => {
    if (!win.isDestroyed()) {
      win.destroy()
    }
  }
  const controller = new AbortController()
  const deadline = setTimeout(destroy, PREVIEW_LOAD_TIMEOUT_MS)
  owner.once('closed', destroy)
  win.webContents.once('render-process-gone', destroy)
  win.once('closed', () => {
    controller.abort()
    owner.off('closed', destroy)
    jar.webRequest.onBeforeRequest(null)
    void jar.clearData().catch(() => undefined)
  })
  let shown = false
  try {
    guardPreview(win, jar, target.origin)
    if ((await loadPrivateDocument(win, jar, target, controller.signal)) && !win.isDestroyed()) {
      win.show()
      shown = true
    }

    return shown
  } finally {
    clearTimeout(deadline)
    if (!shown) {
      destroy()
    }
  }
}
