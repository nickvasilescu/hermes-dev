import { agentUserDeviceMode, type UserDeviceAgent, userDeviceAgentKey, type UserDeviceState } from '@hermes/shared'
import { useStore } from '@nanostores/react'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { $deviceConsents, $macSockets, setMacPairing } from '@/store/user-device'

export function MacPairing({ agent, state }: { agent: UserDeviceAgent; state: UserDeviceState }) {
  const key = userDeviceAgentKey(agent)
  const p = state.pairings?.[key]
  const sockets = useStore($macSockets)
  const waiting = useStore($deviceConsents).some(
    r => r.sessionId.startsWith('paired:') && userDeviceAgentKey(r.agent) === key
  )
  const connected = Object.values(sockets).some(s => s[key] === p?.revision && p?.enabled)
  const [sender, number] = useState('')
  const [dm, thread] = useState('')
  const [saving, busy] = useState(false)
  const [error, fail] = useState('')
  const valid = /^\+[1-9]\d{6,14}$/.test(sender) && (dm === sender || dm === `any;-;${sender}`)
  const off = agentUserDeviceMode(state, agent) === 'off'
  const save = async () => {
    busy(true)
    fail('')
    try {
      await setMacPairing(agent, p?.enabled ? null : { sender, dm })
      number('')
      thread('')
    } catch {
      fail('Could not save this pairing. Check the connection and execution setting.')
    } finally {
      busy(false)
    }
  }
  return (
    <section className="grid gap-2 border-t border-(--ui-stroke-secondary) p-4 text-[length:var(--portal-type-ui-size)]">
      <div className="flex items-center justify-between gap-2">
        <strong>Mac access · {state.descriptor.hostname}</strong>
        <span
          className="font-mono text-[length:var(--portal-type-ui-size)] text-(--portal-text-secondary)"
          role="status"
        >
          {p?.enabled ? (waiting ? 'Awaiting approval' : connected ? 'Connected' : 'Offline') : 'Off'}
        </span>
      </div>
      <p className="m-0 text-(--portal-text-secondary)">
        Allow this agent’s Desktop chats and one verified Photon DM to request Mac work while Hermes Dev is connected.
        Orgo remains the default. The execution setting above applies.
      </p>
      {p?.enabled ? (
        <p className="m-0">iMessage · ending in {p.sender.slice(-4)}</p>
      ) : (
        <div className="grid gap-2 sm:grid-cols-2">
          <label>
            Verified Photon number
            <input
              autoComplete="off"
              className="mt-1 w-full rounded border border-(--ui-stroke-secondary) bg-transparent p-2"
              onChange={e => number(e.target.value.trim())}
              placeholder="+1…"
              type="tel"
              value={sender}
            />
          </label>
          <label>
            iMessage DM ID
            <input
              autoComplete="off"
              className="mt-1 w-full rounded border border-(--ui-stroke-secondary) bg-transparent p-2"
              onChange={e => thread(e.target.value.trim())}
              placeholder="any;-;+1… or +1…"
              value={dm}
            />
          </label>
        </div>
      )}
      {error && <span role="alert">{error}</span>}
      <div>
        <Button disabled={saving || (!p?.enabled && (off || !valid))} onClick={() => void save()} size="sm">
          {p?.enabled ? 'Revoke' : 'Pair this Mac'}
        </Button>
      </div>
    </section>
  )
}
