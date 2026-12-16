import { computed } from 'nanostores'

import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { stableRecord } from '@/lib/stable-array'
import type { SessionInfo } from '@/types/hermes'

import { $clarifyRequests } from './clarify'
import { $connectionRequests } from './connection-request'
import {
  $approvalQueues,
  $secretRequests,
  $sudoRequests,
  $vaultCodeRequests,
  $vaultSaveLoginRequests,
  $vaultUnlockRequests
} from './prompts'
import { $sessions, lineageAliases } from './session'
import { $attentionSessionIds, runtimeSessionOwner, storedSessionIdForRuntimeId } from './session-states'

type InputIndex = Readonly<Record<string, string | null>>
let previous: InputIndex = {}

export function triageInputFacts(row: SessionInfo, inputs: InputIndex, dot?: string) {
  const inputId = inputs[sessionOwnerKey(row)] ?? inputs[row.id]
  return { dot: inputId === null ? undefined : dot, inputId: inputId ?? undefined }
}

// A needs-input dot can stay lit across several requests. Track identities, never prompt
// contents or receipt times: reconnect replays the same IDs. Filing does not answer a card.
export const $triageInputIds = computed(
  [
    $approvalQueues,
    $connectionRequests,
    $sessions,
    $attentionSessionIds,
    $clarifyRequests,
    $secretRequests,
    $sudoRequests,
    $vaultCodeRequests,
    $vaultSaveLoginRequests,
    $vaultUnlockRequests
  ],
  (approvals, connections, sessions, _attention, ...prompts) => {
    const ids = new Map<string, string[]>()
    const add = (runtime: string, token: string) => {
      const owner = runtimeSessionOwner(runtime)
      const id = storedSessionIdForRuntimeId(runtime) ?? runtime
      for (const alias of lineageAliases(id, sessions)) {
        let key = alias
        if (owner && typeof owner === 'object') {
          key = sessionOwnerKey({ connection_id: owner.connectionId, profile: owner.profile, id: alias })
          // Mark the bare dot as accounted for: it must not wake a different owner's twin.
          if (!ids.has(alias)) {
            ids.set(alias, [])
          }
        }
        ids.set(key, [...(ids.get(key) ?? []), token])
      }
    }
    for (const [runtime, queue] of Object.entries(approvals)) {
      for (const item of queue) {
        if (item.requestId) {
          add(runtime, `approval:${item.requestId}`)
        }
      }
    }
    for (const [runtime, request] of Object.entries(connections)) {
      add(runtime, `connection:${request.opId}`)
    }
    for (const requests of prompts) {
      for (const [runtime, request] of Object.entries(requests)) {
        add(runtime, `prompt:${request.requestId}`)
      }
    }
    const next = Object.fromEntries(
      [...ids].map(([id, tokens]) => [id, tokens.length ? JSON.stringify(tokens.sort()) : null])
    )
    return (previous = stableRecord(previous, next))
  }
)
