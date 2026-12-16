import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { isUserDeviceMachineKey, type UserDevicePairing } from '../../../shared/src/user-device'
import { tightenSecretFileMode } from '../hardening'

import type { UserDeviceSettings } from './settings'

type Binding = Pick<UserDevicePairing, 'sender' | 'dm'>

export function isBinding(value: unknown): value is Binding {
  if (!value || typeof value !== 'object') {
    return false
  }
  const { sender, dm } = value as Binding
  return typeof sender === 'string' && /^\+[1-9]\d{6,14}$/.test(sender) && (dm === sender || dm === `any;-;${sender}`)
}

export function readPairing(value: unknown): null | UserDevicePairing {
  if (!value || typeof value !== 'object') {
    return null
  }
  const { revision, enabled, sender, dm } = value as UserDevicePairing
  if (!Number.isSafeInteger(revision) || revision < 1) {
    return null
  }
  if (enabled === false) {
    return { enabled, revision, sender: '', dm: '' }
  }
  return enabled === true && isBinding(value) ? { enabled, revision, sender, dm } : null
}

/** Revocation is durable: the next socket must be able to prove it, even after restart. */
export function withPairing(pairings: UserDeviceSettings['pairings'], key: string, value: Binding | null) {
  const old = pairings[key]
  if (value ? old?.sender === value.sender && old.dm === value.dm : !old?.enabled) {
    return pairings
  }
  const revision = (old?.revision ?? 0) + 1
  if (!Number.isSafeInteger(revision)) {
    throw new Error('Invalid pairing revision.')
  }
  return { ...pairings, [key]: { enabled: !!value, revision, sender: value?.sender ?? '', dm: value?.dm ?? '' } }
}

function installKey(dir: string) {
  const file = path.join(dir, 'user-device-key.pem')
  if (!fs.existsSync(file)) {
    const { privateKey } = crypto.generateKeyPairSync('ed25519')
    fs.writeFileSync(file, privateKey.export({ type: 'pkcs8', format: 'pem' }), { flag: 'wx', mode: 0o600 })
  }
  if (!tightenSecretFileMode(file)) {
    throw new Error('Cannot secure device key.')
  }
  const key = crypto.createPrivateKey(fs.readFileSync(file))
  if (key.asymmetricKeyType !== 'ed25519') {
    throw new Error('Invalid device key.')
  }
  return key
}

export function signPairings(dir: string, settings: UserDeviceSettings, connectionId: string, challenge: string) {
  const entries = Object.entries(settings.pairings).filter(([key]) => isUserDeviceMachineKey(key, connectionId))
  if (!entries.length) {
    return []
  }
  const key = installKey(dir)
  const public_key = crypto.createPublicKey(key).export({ format: 'der', type: 'spki' }).toString('hex')
  return entries.map(([id, pairing]) => {
    const [, profile] = JSON.parse(id) as [string, string]
    const { revision, enabled, sender, dm } = pairing
    const data = ['mac-v1', challenge, settings.deviceId, connectionId, profile, revision, enabled, sender, dm]
    const signature = crypto.sign(null, Buffer.from(JSON.stringify(data)), key).toString('hex')
    return { ...pairing, profile, public_key, signature }
  })
}
