import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test, vi } from 'vitest'

import { createOrgoStreamBroker, findToken, readOrgoApiKey, registerOrgoStreamIpc } from './orgo-stream'

const ID = '998d119b-ab4e-41ae-aff7-673984a66521'
const STREAM = 'https://stream-x.web.orgo.dev'
const DIRECT = 'https://direct-x.web.orgo.dev'

interface FakeComputer {
  adminToken: string
  bashCalls: string[]
  grantStatus: number[]
  grantsIssued: number
  relayRunning: boolean
}

// A stand-in for Orgo's API and the computer's relay: just the routes the broker uses.
function fakeOrgo(computer: FakeComputer): typeof globalThis.fetch {
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status })

  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)

    if (url.endsWith(`/computers/${ID}/public-urls`)) {
      return json({
        public_urls: [
          { port: 8790, url: STREAM },
          { port: 8793, url: DIRECT }
        ]
      })
    }

    if (url.endsWith(`/computers/${ID}/bash`)) {
      const { command } = JSON.parse(String(init?.body))
      computer.bashCalls.push(command)

      if (command.includes('screen-relay up') || command.includes('screen-relay down')) {
        computer.relayRunning = !command.includes('screen-relay down') || command.includes('screen-relay up')
        computer.adminToken = `admin-${computer.bashCalls.length}`
      }

      const status = computer.relayRunning ? JSON.stringify({ session: { token: computer.adminToken } }) : ''

      return json({ output: command.includes('status') ? status : '' })
    }

    if (url.endsWith(`/computers/${ID}`)) {
      return json({ vnc_password: 'pw' })
    }

    if (url.startsWith(`${STREAM}/grants/control`)) {
      const forced = computer.grantStatus.shift()
      const auth = new Headers(init?.headers).get('authorization')

      if (forced) {
        return new Response('grant_limit', { status: forced })
      }

      if (auth !== `Bearer ${computer.adminToken}`) {
        return new Response('unauthorized', { status: 401 })
      }

      computer.grantsIssued++

      return json({ token: `grant-${computer.grantsIssued}`, expires_in: 3600 })
    }

    if (url === `${DIRECT}/healthz`) {
      return json({ ok: true, v: 1 })
    }

    return new Response('not found', { status: 404 })
  }) as typeof globalThis.fetch
}

const computer = (over: Partial<FakeComputer> = {}): FakeComputer => ({
  adminToken: 'admin-0',
  bashCalls: [],
  grantStatus: [],
  grantsIssued: 0,
  relayRunning: true,
  ...over
})

test('connects with a grant, the direct signaller and the audio socket', async () => {
  const box = computer()
  const broker = createOrgoStreamBroker({ apiKey: () => 'sk', fetch: fakeOrgo(box) })
  const link = await broker.connect(ID.toUpperCase())

  assert.equal(link.streamUrl, STREAM)
  assert.equal(link.directUrl, DIRECT)
  assert.equal(link.grant, 'grant-1')
  assert.match(link.audioUrl ?? '', /^wss:\/\/www\.orgo\.ai\/desktops\/998d119b-[^/]+\/ws\/audio\?token=pw&/)
})

test('uses the session credential in main for UTF-8 clipboard requests, never a renderer URL or a viewer grant', async () => {
  const box = computer()
  const otherRoutes = fakeOrgo(box)
  const requests: RequestInit[] = []
  const text = 'π\n🦊'.repeat(501)
  const broker = createOrgoStreamBroker({
    apiKey: () => 'sk',
    fetch: async (url, init) => {
      if (String(url) !== `${STREAM}/clipboard`) {
        return otherRoutes(url, init)
      }
      requests.push(init!)
      return Response.json(init?.method === 'POST' ? { length: Buffer.byteLength(text) } : { text })
    }
  })
  const { grant } = await broker.connect(ID)
  assert.equal(await broker.readClipboard(grant), text)
  await broker.writeClipboard(grant, text)
  assert.equal(requests[1].body, text)
  for (const init of requests) {
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${box.adminToken}`)
    assert.equal(init.redirect, 'error')
  }
  await assert.rejects(broker.writeClipboard(grant, '🦊'.repeat(65537)))
  await assert.rejects(broker.readClipboard('https://not-a-computer.example'))
  broker.forget(ID)
  await assert.rejects(broker.readClipboard(grant))
  assert.equal(requests.length, 2)
})

test('only the focused controller can use the clipboard for its own stream', async () => {
  const ipc = { handle: vi.fn(), on: vi.fn() }
  const otherRoutes = fakeOrgo(computer())
  const fetch = vi.fn((url: string, init?: RequestInit) =>
    url === `${STREAM}/clipboard` ? Promise.resolve(Response.json({ text: 'first' })) : otherRoutes(url, init)
  )
  vi.stubEnv('ORGO_API_KEY', 'test')
  vi.stubGlobal('fetch', fetch)
  try {
    registerOrgoStreamIpc(ipc)
    const handlers = new Map([...ipc.handle.mock.calls, ...ipc.on.mock.calls].map(([name, fn]) => [name, fn]))
    let focused = true
    const sender = Object.assign(new EventEmitter(), {
      isDestroyed: () => false,
      isFocused: () => focused,
      mainFrame: {},
      setIgnoreMenuShortcuts: vi.fn()
    })
    const event = { sender, senderFrame: sender.mainFrame }
    const input = handlers.get('hermes:orgo-stream:input')
    const read = handlers.get('hermes:orgo-stream:read-clipboard')
    const { grant } = await handlers.get('hermes:orgo-stream:connect')(event, ID)
    assert.throws(() => read(event, grant), /Focus/)
    input(event, grant)
    assert.equal(await read(event, grant), 'first')
    assert.throws(() => read(event, 'other'), /Focus/)
    assert.throws(() => read({ sender, senderFrame: {} }, grant), /Focus/)
    focused = false
    assert.throws(() => read(event, grant), /Focus/)
    input(event, null)
    focused = true
    assert.throws(() => read(event, grant), /Focus/)
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  }
})

test('hands the same grant out again until it nears expiry', async () => {
  const box = computer()
  const broker = createOrgoStreamBroker({ apiKey: () => 'sk', fetch: fakeOrgo(box) })

  await broker.connect(ID)
  await broker.connect(ID)
  assert.equal(box.grantsIssued, 1)

  broker.forget(ID)
  assert.equal((await broker.connect(ID)).grant, 'grant-2')
})

test('a watcher renewing a shared grant does not revoke the controller or a newer grant', async () => {
  const box = computer()
  const routes = fakeOrgo(box)
  const broker = createOrgoStreamBroker({
    apiKey: () => 'test',
    fetch: async (url, init) =>
      String(url) === `${STREAM}/clipboard` ? Response.json({ text: 'selection' }) : routes(url, init)
  })
  const controller = await broker.connect(ID)
  const watcher = await broker.connect(ID)
  assert.equal(watcher.grant, controller.grant)
  broker.forget(ID, watcher.grant)
  const replacement = await broker.connect(ID)
  assert.notEqual(replacement.grant, watcher.grant)
  assert.equal(await broker.readClipboard(controller.grant), 'selection')
  broker.forget(ID, watcher.grant)
  assert.equal((await broker.connect(ID)).grant, replacement.grant)
  assert.equal(await broker.readClipboard(replacement.grant), 'selection')
})

test('re-reads the admin token when the relay restarted under it', async () => {
  const box = computer()
  const broker = createOrgoStreamBroker({ apiKey: () => 'sk', fetch: fakeOrgo(box) })

  const { grant } = await broker.connect(ID)
  box.adminToken = 'admin-after-restart'
  broker.forget(ID, grant)

  assert.equal((await broker.connect(ID)).grant, 'grant-2')
  await assert.rejects(broker.readClipboard(grant), /expired/)
})

test('starts a stopped relay, and restarts a full one', async () => {
  const stopped = computer({ relayRunning: false })
  await createOrgoStreamBroker({ apiKey: () => 'sk', fetch: fakeOrgo(stopped) }).connect(ID)
  assert.ok(
    stopped.bashCalls.some(c => c.includes(`screen-relay up -d --name pcnew`) && c.includes(`--public ${STREAM}`))
  )

  const full = computer({ grantStatus: [503] })
  assert.equal(
    (await createOrgoStreamBroker({ apiKey: () => 'sk', fetch: fakeOrgo(full) }).connect(ID)).grant,
    'grant-1'
  )
  assert.ok(full.bashCalls.some(c => c.includes('screen-relay down')))
})

test('refuses ids that are not Orgo computers, and asks for a sign-in without a key', async () => {
  const broker = createOrgoStreamBroker({ apiKey: () => null, fetch: fakeOrgo(computer()) })

  await assert.rejects(broker.connect('../etc'), /Not an Orgo computer id/)
  await assert.rejects(broker.connect(ID), /orgo login/)
})

test('reads the key from ORGO_API_KEY, else the orgo CLI profile', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'orgo-home-'))
  fs.mkdirSync(path.join(home, '.orgo'))
  fs.writeFileSync(
    path.join(home, '.orgo', 'credentials.json'),
    JSON.stringify({ current: 'work', profiles: { work: { apiKey: 'sk_cli' } } })
  )

  assert.equal(readOrgoApiKey(home, {}), 'sk_cli')
  assert.equal(readOrgoApiKey(home, { ORGO_API_KEY: 'sk_env' }), 'sk_env')
  assert.equal(readOrgoApiKey(path.join(home, 'nowhere'), {}), null)
})

test('lists only visible machine metadata and requests the selected screen separately', async () => {
  const calls: string[] = []
  const broker = createOrgoStreamBroker({
    apiKey: () => 'key',
    fetch: async input => {
      const url = String(input)
      calls.push(url)
      const item = { id: ID, name: 'Studio', os: 'macos', status: 'running', vnc_password: 'private' }
      return Response.json(
        url.endsWith('/workspaces')
          ? {
              workspaces: [
                {
                  name: 'Lab',
                  desktops: [
                    item,
                    item,
                    { ...item, id: 'invalid' },
                    { ...item, id: '11111111-1111-1111-1111-111111111111', permissions: { canView: false } }
                  ]
                }
              ]
            }
          : { password: 'private' }
      )
    }
  })
  assert.deepEqual(await broker.list(), [
    { computerId: ID, name: 'Studio', workspace: 'Lab', os: 'macos', status: 'running' }
  ])
  assert.equal(calls.length, 1)
  await assert.rejects(broker.screenPassword('../other'))
  assert.equal(await broker.screenPassword(ID), 'private')
  assert.deepEqual(calls, [
    'https://www.orgo.ai/api/workspaces',
    `https://www.orgo.ai/api/computers/${ID}/vnc-password`
  ])
})

test('finds the relay token anywhere in its status', () => {
  assert.equal(findToken({ session: { viewer: { token: 't' } } }), 't')
  assert.equal(findToken({ token: '' }), undefined)
})
test('requests a scaled in-memory JPEG and rejects invalid image data and paths', async () => {
  const fetch = vi.fn(async (_url: RequestInfo | URL) => Response.json({ image: '/9j/AA==', mime_type: 'image/jpeg' }))
  const broker = createOrgoStreamBroker({ apiKey: () => 'key', fetch })
  await assert.rejects(broker.snapshot('../other'))
  assert.equal(fetch.mock.calls.length, 0)
  assert.equal(await broker.snapshot(ID), 'data:image/jpeg;base64,/9j/AA==')
  assert.equal(
    fetch.mock.calls[0][0],
    `https://www.orgo.ai/api/computers/${ID}/screenshot?response_format=base64&format=jpeg&quality=75&scale=0.3`
  )
  fetch.mockResolvedValueOnce(Response.json({ image: 'not an image' }))
  await assert.rejects(broker.snapshot(ID))
})
