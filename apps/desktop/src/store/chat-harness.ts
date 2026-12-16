import type { SlashExecResponse } from '@/app/types'
import type { HermesGateway } from '@/hermes'
import { queryClient } from '@/lib/query-client'

import { ambientRequestFor } from './session-gone-latch'
import { knownOwnerForSession, requestForOwnedSession, storedSessionIdForRuntimeId } from './session-states'

export function harnessKey(sessionId: string) {
  return ['chat-harness', storedSessionIdForRuntimeId(sessionId) ?? sessionId, knownOwnerForSession(sessionId)] as const
}

function harnessFromOutput(output: string) {
  const name = /^Harness: (Pi|Hermes)\b/.exec(output.trim())?.[1]

  return name === 'Pi' || name === 'Hermes' ? name : null
}

export async function readHarness(gateway: HermesGateway, sessionId: string, signal: AbortSignal) {
  const result = await requestForOwnedSession<SlashExecResponse>(
    sessionId,
    ambientRequestFor(gateway),
    'slash.exec',
    { command: 'pi status', session_id: sessionId },
    undefined,
    signal
  )
  const harness = harnessFromOutput(result?.output ?? '')

  if (!harness) {
    throw new Error(result?.output || result?.warning || '/pi status: no output')
  }

  return harness
}

/** A typed switch and a picker selection land here. Never let a slower status read undo the reply. */
export function applyHarnessOutput(queryKey: ReturnType<typeof harnessKey>, output: string) {
  const harness = harnessFromOutput(output)

  if (harness) {
    void queryClient.cancelQueries({ queryKey, exact: true })
    queryClient.setQueryData(queryKey, harness)
  }
}
