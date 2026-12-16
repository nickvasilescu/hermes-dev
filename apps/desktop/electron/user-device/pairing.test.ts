import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { userDeviceAgentKey, type UserDeviceState } from '../../../shared/src/user-device'
import type { RegistryConnection } from '../connection-registry'

import type { UserDeviceBridge } from './bridge-types'
import { registerUserDeviceIpc } from './ipc'

const electron = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => unknown>(), dir: '' }))
vi.mock('electron', () => ({
  app: { getPath: () => electron.dir },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: (name: string, fn: (...args: unknown[]) => unknown) => electron.handlers.set(name, fn) }
}))

const agent = { connectionId: 'spark', profile: 'coder' }
const key = userDeviceAgentKey(agent)
const sender = '+15555550123'
const value = { dm: `any;-;${sender}`, sender }
const challenge = 'a'.repeat(64)
const call = (name: string, ...args: unknown[]) => electron.handlers.get(`hermes:user-device:${name}`)!({}, ...args)
const pair = (v: typeof value | null) => call('set-pairing', agent, v) as UserDeviceState
const sign = (nonce = challenge) =>
  call('sign-pairings', 'spark', nonce) as Awaited<ReturnType<UserDeviceBridge['signPairings']>>

const saved: RegistryConnection = { id: 'spark', kind: 'ssh', label: 'Spark', host: 'test.invalid' }
let connections: RegistryConnection[]
let api: ReturnType<typeof registerUserDeviceIpc>
function start(platform: NodeJS.Platform = 'darwin') {
  api = registerUserDeviceIpc({
    findOnPath: () => null,
    hermesHome: electron.dir,
    host: () => ({
      appVersion: '0',
      arch: 'x64',
      env: {},
      exists: file => file === '/bin/bash',
      findOnPath: () => null,
      hermesToolsDirs: [],
      home: electron.dir,
      hostname: 'test',
      platform,
      readText: () => '',
      readdir: () => [],
      release: '',
      run: () => '',
      tmpdir: electron.dir,
      username: 'tester',
      version: ''
    }),
    readRegistry: () => ({ connections }),
    rememberLog: vi.fn()
  })
}

beforeEach(() => {
  electron.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'device-pairing-'))
  connections = [saved]
  start()
})
afterEach(() => {
  api.dispose()
  fs.rmSync(electron.dir, { force: true, recursive: true })
})

describe('Mac pairing', () => {
  it('requires fresh socket proof and rejects stale approval and changed profile', () => {
    const session = `paired:1:${challenge}:photon:${'c'.repeat(64)}`
    const grant = (target = agent) => call('grant', target, session, 'once')
    pair(value)
    expect(grant()).toMatchObject({ ok: false })
    sign()
    expect(grant()).toMatchObject({ ok: true })
    expect(grant({ ...agent, profile: 'other' })).toMatchObject({ ok: false })
    call('drop-pairing-socket', agent.connectionId, challenge)
    expect(grant()).toMatchObject({ ok: false })
    sign()
    pair(null)
    expect(grant()).toMatchObject({ ok: false })
  })

  it('signs only the explicit binding and keeps an install key and a monotonic tombstone across restart', () => {
    const state = pair(value)
    expect(state.agents).toEqual({})
    expect(state.pairings?.[key]).toEqual({ ...value, enabled: true, revision: 1 })
    expect(pair(value)).toEqual(state)
    const [first] = sign()
    const publicKey = crypto.createPublicKey({ key: Buffer.from(first.public_key, 'hex'), format: 'der', type: 'spki' })
    expect(publicKey.asymmetricKeyType).toBe('ed25519')
    expect(fs.statSync(path.join(electron.dir, 'user-device-key.pem')).mode & 0o777).toBe(0o600)
    const verify = (entry: typeof first, nonce: string) => {
      const data = [
        'mac-v1',
        nonce,
        state.descriptor.device_id,
        'spark',
        'coder',
        entry.revision,
        entry.enabled,
        entry.sender,
        entry.dm
      ]
      expect(
        crypto.verify(null, Buffer.from(JSON.stringify(data)), publicKey, Buffer.from(entry.signature, 'hex'))
      ).toBe(true)
    }
    expect(first).toEqual({
      ...state.pairings?.[key],
      profile: 'coder',
      public_key: expect.stringMatching(/^[0-9a-f]+$/),
      signature: expect.stringMatching(/^[0-9a-f]{128}$/)
    })
    verify(first, challenge)
    pair(null)
    api.dispose()
    start()
    const nonce = 'b'.repeat(64)
    const [disabled] = sign(nonce)
    expect(disabled).toMatchObject({ enabled: false, revision: 2, sender: '', dm: '', public_key: first.public_key })
    verify(disabled, nonce)
    expect(pair({ sender, dm: sender }).pairings?.[key]?.revision).toBe(3)
  })
})
