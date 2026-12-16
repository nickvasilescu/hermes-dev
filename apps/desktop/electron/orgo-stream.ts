// The Computer page's way onto an Orgo computer's live stream, without pc.new running anywhere.
//
// The computer runs screen-relay (H.264 at up to 120 fps on port 8790) and pc-direct (a WebRTC
// signaller on 8793), each behind an Orgo public URL. A viewer needs a short-lived grant, and only
// the relay's admin token can mint one. That token, and the Orgo API key used to read it off the
// computer, stay in this process: the renderer gets the two URLs, a grant and the audio socket.
//
// The API key is the one the `orgo` CLI saved (`orgo login`), or ORGO_API_KEY.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import type { IpcMain, IpcMainInvokeEvent } from 'electron'

import { remoteInputOwner, setRemoteInput } from './window-accelerator'

const ORGO_API = 'https://www.orgo.ai/api'
const RELAY_PORT = 8790
const DIRECT_PORT = 8793
const RELAY_SESSION = 'pcnew'
const GRANT_TTL_S = 3600
const MAX_CLIPBOARD_BYTES = 256 * 1024
// A grant this close to expiry is replaced rather than handed out again.
const GRANT_REUSE_MARGIN_MS = 10 * 60 * 1000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const PATH_PREFIX = 'export PATH=/usr/local/bin:$PATH;'
// pc.new's tuning for the relay, so a relay started from here streams the same way.
const UP_ENV =
  'SCREEN_RELAY_FPS=120 SCREEN_RELAY_BITRATE_MIN=24000000 SCREEN_RELAY_BITRATE_START=40000000 SCREEN_RELAY_BITRATE_MAX=80000000'

export interface OrgoStreamConnection {
  streamUrl: string
  directUrl?: string
  grant: string
  expiresAt: number
  audioUrl?: string
}

type Fetch = typeof globalThis.fetch

interface Computer {
  streamUrl: string
  directUrl?: string
  adminToken?: string
  grant?: { token: string; expiresAt: number }
}

/** The Orgo API key: ORGO_API_KEY, else the current profile of the `orgo` CLI's credentials. */
export function readOrgoApiKey(home = os.homedir(), env: NodeJS.ProcessEnv = process.env): null | string {
  if (env.ORGO_API_KEY) {
    return env.ORGO_API_KEY
  }

  try {
    const creds = JSON.parse(fs.readFileSync(path.join(home, '.orgo', 'credentials.json'), 'utf8'))
    const key = creds?.profiles?.[creds?.current]?.apiKey

    return typeof key === 'string' && key ? key : null
  } catch {
    return null
  }
}

/** The first `token` string anywhere in screen-relay's `status --json --show-token` output. */
export function findToken(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') {
    return undefined
  }

  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (key === 'token' && typeof inner === 'string' && inner) {
      return inner
    }

    const nested = findToken(inner)

    if (nested) {
      return nested
    }
  }

  return undefined
}

class GrantRefused extends Error {
  constructor(
    readonly status: number,
    body: string
  ) {
    super(`The stream refused a viewer pass (${status}): ${body.slice(0, 120)}`)
  }
}

export function createOrgoStreamBroker({ apiKey, fetch }: { apiKey: () => null | string; fetch: Fetch }) {
  const computers = new Map<string, Computer>()
  // A second view can renew early while the controller's original grant is still live.
  const issued = new Map<string, { computer: Computer; expiresAt: number }>()

  function invalidateSession(computer: Computer) {
    computer.grant = undefined
    for (const [token, session] of issued) {
      if (session.computer === computer) {
        issued.delete(token)
      }
    }
  }

  async function orgo<T>(route: string, init: RequestInit = {}): Promise<T> {
    const key = apiKey()

    if (!key) {
      throw new Error('Sign in to Orgo first: run `orgo login` in a terminal.')
    }

    const res = await fetch(`${ORGO_API}${route}`, {
      ...init,
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' }
    })
    const text = await res.text()

    if (!res.ok) {
      throw new Error(`Orgo answered ${res.status} on ${route.split('?')[0]}: ${text.slice(0, 160)}`)
    }

    return (text ? JSON.parse(text) : {}) as T
  }

  const bash = async (computerId: string, command: string, timeout = 60) =>
    (
      await orgo<{ output?: string }>(`/computers/${computerId}/bash`, {
        method: 'POST',
        body: JSON.stringify({ command, timeout })
      })
    ).output ?? ''

  async function locate(computerId: string): Promise<Computer> {
    const known = computers.get(computerId)

    if (known) {
      return known
    }

    const list = await orgo<{ public_urls?: { port: number; url: string }[] }>(`/computers/${computerId}/public-urls`)
    const urlFor = (port: number) => list.public_urls?.find(u => u.port === port)?.url
    const streamUrl = urlFor(RELAY_PORT)

    if (!streamUrl) {
      throw new Error(
        "This computer has no stream engine yet. pc.new installs it the first time it opens a computer's screen."
      )
    }

    const computer: Computer = { streamUrl, directUrl: urlFor(DIRECT_PORT) }
    computers.set(computerId, computer)

    return computer
  }

  async function readAdminToken(computerId: string, computer: Computer): Promise<string> {
    const status = `${PATH_PREFIX} screen-relay status --name ${RELAY_SESSION} --json --show-token 2>/dev/null`
    const parse = (out: string) => {
      try {
        return findToken(JSON.parse(out.trim() || '{}'))
      } catch {
        return undefined
      }
    }

    let token = parse(await bash(computerId, status))

    if (!token) {
      // The relay is installed but not running (a reboot): start it the way pc.new does. Its output
      // carries the viewer token, so it is dropped.
      const up = `${UP_ENV} screen-relay up -d --name ${RELAY_SESSION} --display :99 --desktop none --backend x11 --port ${RELAY_PORT} --bind 0.0.0.0 --public ${computer.streamUrl} --yes >/dev/null 2>&1`
      token = parse(await bash(computerId, `${PATH_PREFIX} ${up}; ${status}`, 90))
    }

    if (!token) {
      throw new Error("The computer's stream engine did not start.")
    }

    if (computer.adminToken && computer.adminToken !== token) {
      // A restarted relay must never accept clipboard requests from its previous session.
      invalidateSession(computer)
    }
    return (computer.adminToken = token)
  }

  async function requestGrant(computer: Computer): Promise<{ token: string; expiresAt: number }> {
    const res = await fetch(`${computer.streamUrl}/grants/control?ttl=${GRANT_TTL_S}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${computer.adminToken}` }
    })
    const text = await res.text()

    if (!res.ok) {
      throw new GrantRefused(res.status, text)
    }

    const body = JSON.parse(text) as { token: string; expires_in?: number }

    return { token: body.token, expiresAt: Date.now() + (body.expires_in ?? GRANT_TTL_S) * 1000 }
  }

  async function grantFor(computerId: string, computer: Computer) {
    if (computer.grant && computer.grant.expiresAt - Date.now() > GRANT_REUSE_MARGIN_MS) {
      return computer.grant
    }

    if (!computer.adminToken) {
      await readAdminToken(computerId, computer)
    }

    try {
      computer.grant = await requestGrant(computer)
    } catch (error) {
      if (!(error instanceof GrantRefused)) {
        throw error
      }

      // A restarted relay has a new admin token; a full one (503 grant_limit) is restarted to clear it.
      if (error.status === 503) {
        await bash(computerId, `${PATH_PREFIX} screen-relay down --name ${RELAY_SESSION} >/dev/null 2>&1`)
      }

      await readAdminToken(computerId, computer)
      computer.grant = await requestGrant(computer)
    }

    return computer.grant
  }

  async function directIfUp(directUrl: string | undefined): Promise<string | undefined> {
    if (!directUrl) {
      return undefined
    }

    try {
      const res = await fetch(`${directUrl}/healthz`, { signal: AbortSignal.timeout(4000) })
      const body = (await res.json()) as { ok?: boolean }

      return res.ok && body.ok ? directUrl : undefined
    } catch {
      return undefined
    }
  }

  async function audioUrl(computerId: string): Promise<string | undefined> {
    try {
      const { vnc_password: password } = await orgo<{ vnc_password?: null | string }>(`/computers/${computerId}`)

      return password
        ? `wss://www.orgo.ai/desktops/${computerId}/ws/audio?${new URLSearchParams({ token: password, sample_rate: '48000', channels: '2' })}`
        : undefined
    } catch {
      return undefined
    }
  }

  // screen-relay only accepts the session token on /clipboard, not the viewer grant. Never
  // accept a destination from the renderer, follow redirects or include clipboard text in errors.
  async function clipboardRequest(grant: unknown, text?: string) {
    const session = typeof grant === 'string' ? issued.get(grant) : undefined
    if (!session?.computer.adminToken || session.expiresAt <= Date.now()) {
      throw new Error('The computer connection expired.')
    }
    const { adminToken, streamUrl } = session.computer
    const response = await fetch(`${streamUrl}/clipboard`, {
      body: text,
      cache: 'no-store',
      headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'text/plain;charset=utf-8' },
      method: text === undefined ? 'GET' : 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000)
    })
    if (!response.ok) {
      throw new Error(`Computer clipboard unavailable (${response.status}).`)
    }

    return (await response.json()) as { length?: number; text?: string }
  }

  return {
    async readClipboard(grant: unknown): Promise<string> {
      const { text } = await clipboardRequest(grant)
      if (typeof text !== 'string' || Buffer.byteLength(text) > MAX_CLIPBOARD_BYTES) {
        throw new Error('Invalid computer clipboard text.')
      }

      return text
    },
    async writeClipboard(grant: unknown, text: unknown): Promise<void> {
      if (typeof text !== 'string' || !text || Buffer.byteLength(text) > MAX_CLIPBOARD_BYTES) {
        throw new Error('Paste requires up to 256 KiB of text.')
      }
      const { length } = await clipboardRequest(grant, text)
      if (length !== Buffer.byteLength(text)) {
        throw new Error('Computer did not accept all clipboard text.')
      }
    },
    async list() {
      type Item = { id: string; name: string; os: string; status: string; permissions?: { canView?: boolean } }
      type Workspace = { name: string; desktops?: Item[] }
      const { workspaces } = await orgo<{ workspaces: Workspace[] }>('/workspaces', {
        signal: AbortSignal.timeout(15000)
      })
      const seen = new Set<string>()
      return workspaces.flatMap(({ name: workspace, desktops }) =>
        (desktops ?? []).flatMap(item => {
          const computerId = item.id?.toLowerCase()
          if (
            !UUID.test(computerId) ||
            seen.has(computerId) ||
            item.status === 'deleted' ||
            item.permissions?.canView === false
          ) {
            return []
          }
          seen.add(computerId)
          return [
            { computerId, name: item.name || computerId.slice(0, 8), os: item.os, status: item.status, workspace }
          ]
        })
      )
    },
    async snapshot(id: unknown) {
      if (typeof id !== 'string' || !UUID.test(id)) {
        throw new Error('Invalid computer')
      }
      const { image, mime_type: mime } = await orgo<{ image: string; mime_type: string }>(
        `/computers/${id}/screenshot?response_format=base64&format=jpeg&quality=75&scale=0.3`,
        { signal: AbortSignal.timeout(12000) }
      )
      if (
        mime !== 'image/jpeg' ||
        typeof image !== 'string' ||
        image.length > 2000000 ||
        !image.startsWith('/9j/') ||
        /[^A-Za-z0-9+/=]/.test(image)
      ) {
        throw new Error('Invalid preview')
      }
      return `data:image/jpeg;base64,${image}`
    },
    async screenPassword(rawId: unknown) {
      if (typeof rawId !== 'string' || !UUID.test(rawId)) {
        throw new Error('Not an Orgo computer id.')
      }
      const { password } = await orgo<{ password: string }>(`/computers/${rawId}/vnc-password`, {
        signal: AbortSignal.timeout(15000)
      })
      if (typeof password !== 'string' || !password) {
        throw new Error('Screen unavailable.')
      }
      return password
    },
    async connect(rawId: unknown): Promise<OrgoStreamConnection> {
      const computerId = typeof rawId === 'string' ? rawId.toLowerCase() : ''

      if (!UUID.test(computerId)) {
        throw new Error('Not an Orgo computer id.')
      }

      const computer = await locate(computerId)
      const [grant, directUrl, audio] = await Promise.all([
        grantFor(computerId, computer),
        directIfUp(computer.directUrl),
        audioUrl(computerId)
      ])

      for (const [token, session] of issued) {
        if (session.expiresAt <= Date.now()) {
          issued.delete(token)
        }
      }
      issued.set(grant.token, { computer, expiresAt: grant.expiresAt })

      return {
        streamUrl: computer.streamUrl,
        directUrl,
        grant: grant.token,
        expiresAt: grant.expiresAt,
        audioUrl: audio
      }
    },
    forget(rawId: unknown, rejectedGrant?: unknown) {
      const computer = typeof rawId === 'string' ? computers.get(rawId.toLowerCase()) : undefined
      if (!computer) {
        return
      }
      if (rejectedGrant === undefined) {
        invalidateSession(computer)
      } else if (computer.grant?.token === rejectedGrant) {
        // A watcher's failed handshake only retires that cached pass for future connections.
        // An established controller may still be using it, or another view may have renewed it.
        computer.grant = undefined
      }
    }
  }
}

function requireController({ sender, senderFrame }: IpcMainInvokeEvent, grant: unknown) {
  if (senderFrame !== sender.mainFrame || !sender.isFocused() || !grant || remoteInputOwner(sender) !== grant) {
    throw new Error('Focus the computer screen first.')
  }
}

export function registerOrgoStreamIpc(ipcMain: Pick<IpcMain, 'handle' | 'on'>) {
  const broker = createOrgoStreamBroker({ apiKey: () => readOrgoApiKey(), fetch: globalThis.fetch })
  ipcMain.handle('hermes:orgo-stream:snapshot', async ({ sender, senderFrame }, id) => {
    if (!senderFrame || senderFrame !== sender.mainFrame) {
      return null
    }
    return broker.snapshot(id).catch(() => null)
  })
  ipcMain.handle('hermes:orgo-stream:list', () => broker.list())
  ipcMain.handle('hermes:orgo-stream:screen', ({ sender, senderFrame }, id) => {
    if (!senderFrame || senderFrame !== sender.mainFrame || !sender.isFocused()) {
      throw new Error('Focus the computer first.')
    }
    return broker.screenPassword(id)
  })
  ipcMain.handle('hermes:orgo-stream:connect', (_event, computerId) => broker.connect(computerId))
  ipcMain.handle('hermes:orgo-stream:forget', (_event, computerId, grant) => broker.forget(computerId, grant))
  ipcMain.on('hermes:orgo-stream:input', ({ sender, senderFrame }, grant) => {
    if (senderFrame === sender.mainFrame) {
      setRemoteInput(sender, typeof grant === 'string' ? grant : null)
    }
  })
  ipcMain.handle('hermes:orgo-stream:read-clipboard', (event, grant) => {
    requireController(event, grant)
    return broker.readClipboard(grant)
  })
  ipcMain.handle('hermes:orgo-stream:write-clipboard', (event, grant, text) => {
    requireController(event, grant)
    return broker.writeClipboard(grant, text)
  })
}
