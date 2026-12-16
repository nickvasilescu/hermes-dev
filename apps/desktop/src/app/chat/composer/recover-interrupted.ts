import type { GatewayRequest } from '@/app/session/hooks/use-prompt-actions/utils'
import { HermesGateway } from '@/hermes'
import { RECONNECT_ATTEMPT_TIMEOUT_MS, withTimeout } from '@/lib/with-timeout'
import { getQueuedPrompts, type QueuedPromptEntry } from '@/store/composer-queue'
import { dialRoute, mintSecondaryWsUrl } from '@/store/gateway-socket-entry'
import { notify } from '@/store/notifications'
import { reconcileRuntimeInfoPending } from '@/store/pending-submissions'
import { $sessions, sessionMatchesStoredId } from '@/store/session'
import { isSessionOwnerRoute, sessionOwnerMatchesRoute, type SessionOwnerRoute } from '@/store/session-request-router'
import {
  $attentionSessionIds,
  $workingSessionIds,
  knownOwnerForSession,
  sessionOwnerOpenable,
  storedSessionIdForRuntimeId
} from '@/store/session-states'
import type { SessionRuntimeInfo } from '@/types/hermes'

interface Recovery {
  session: string
  id: string
  generation: number
  queued: boolean
  resume: boolean
  check: () => void
}
interface Receipt {
  admission_id: string
  status: string
  outcome?: string
  execution_generation: number
}
interface Snapshot {
  session_id: string
  stored_session_id: string
  running: boolean
  queue_held?: boolean
  prompts: unknown[]
  open_requests: unknown[]
  pending: Receipt[]
  revision: number
  execution_generation: number
  authority_epoch: number
  info: SessionRuntimeInfo & {
    workspace?: string
    resume_supported?: boolean
    harness?: string
    native_session_id?: string
    profile_name?: string
  }
}
const changed = 'The session changed. Reopen it and check the latest turn before continuing.'
const unsupported = 'Safe resume is unavailable for this session. No fallback will be started.'
const continuation =
  'The last turn was interrupted. Check saved progress and existing results first. Do not repeat commands, retry side effects, change harness or workspace, or assume approval. Continue only clearly unfinished, safe work within the original permissions. If progress or intent is unclear, ask me before acting.'

// Existing canonical owners keep their harness on same-session submits. If an owner
// identifies a native binding, require explicit support rather than guessing an adapter.
function canContinue(info: Snapshot['info']) {
  if (info.resume_supported === false) {
    return false
  }
  if (!info.native_session_id && (!info.harness || /^(pi|hermes)$/i.test(info.harness))) {
    return true
  }
  return Boolean(
    info.native_session_id?.trim() && info.harness?.trim() && info.cwd?.trim() && info.resume_supported === true
  )
}

function idle(snapshot: Snapshot) {
  return (
    snapshot.running === false &&
    !snapshot.queue_held &&
    snapshot.prompts?.length === 0 &&
    snapshot.open_requests?.length === 0 &&
    Array.isArray(snapshot.pending) &&
    Number.isSafeInteger(snapshot.revision) &&
    Number.isSafeInteger(snapshot.authority_epoch) &&
    Number.isSafeInteger(snapshot.execution_generation)
  )
}

// Re-read on the socket doing the write: its canonical protocol retains the lost generation,
// which need not equal the session's current execution generation. Never retry a lost ACK.
export async function recoverOnOwner(request: GatewayRequest, action: Recovery) {
  const { session, id, generation, queued, resume, check } = action
  const read = async () => {
    check()
    const state = await request<Snapshot>('session.resume', { session_id: session, omit_messages: true })
    check()
    if (state.session_id !== session || state.stored_session_id !== session) {
      throw new Error(changed)
    }
    if (state.info?.pending_submissions) {
      reconcileRuntimeInfoPending(session, state.info)
    }
    if (!idle(state)) {
      throw new Error(changed)
    }
    if ((resume || queued) && !canContinue(state.info)) {
      throw new Error(unsupported)
    }
    return state
  }
  const before = await read()
  const [head, ...tail] = before.pending
  if (
    head?.status !== 'unknown' ||
    head.admission_id !== id ||
    head.execution_generation !== generation ||
    tail.some(item => item.status !== 'queued') ||
    Boolean(tail.length) !== queued
  ) {
    throw new Error(changed)
  }
  const result = await request<Receipt>('prompt.resolve_unknown', {
    session_id: session,
    admission_id: id,
    execution_generation: generation
  })
  if (result.status !== 'terminal' || result.admission_id !== id || result.execution_generation !== generation) {
    throw new Error(changed)
  }
  if (!resume || queued || result.outcome === 'completed') {
    return
  }
  if (result.outcome !== 'interrupted') {
    throw new Error(changed)
  }
  // A captured answer, another send, a new owner epoch or a new claim supersedes this click.
  // The resolution itself bumps only revision, exactly once. Never select a harness or create a session.
  const after = await read()
  assertUnchanged(before, after)
  const receipt = await request<Receipt>('prompt.submit', {
    session_id: session,
    submission_id: `resume:${id}:${generation}`,
    text: continuation
  })
  if (
    !receipt.admission_id ||
    !['queued', 'started', 'terminal'].includes(receipt.status) ||
    (receipt.status === 'terminal' && receipt.outcome !== 'completed')
  ) {
    throw new Error(changed)
  }
}

// A normal Desktop prompt on a paired Mac socket may bind that device to the new admission.
// Mint a separate ticket for this exact registry route. With no dialTarget HermesGateway declares
// neither a user device nor Mac pairing. Never fall back to the ambient socket for a new prompt.
async function withoutDevice(owner: SessionOwnerRoute, action: Recovery) {
  const desktop = window.hermesDesktop
  if (!desktop?.getConnectionFor || !desktop.getGatewayWsUrlFor) {
    throw new Error(unsupported)
  }
  const { connectionId, profile } = owner
  const route = { connectionId, profile }
  const conn = await withTimeout(
    dialRoute(desktop.getConnectionFor, route, false),
    RECONNECT_ATTEMPT_TIMEOUT_MS,
    unsupported
  )
  if (
    (conn.connectionId && conn.connectionId !== connectionId) ||
    (conn.sharedRemote && conn.profile && ![profile, owner.targetProfile].includes(conn.profile))
  ) {
    throw new Error(changed)
  }
  const url = await mintSecondaryWsUrl(
    route,
    false,
    { getGatewayWsUrl: () => desktop.getGatewayWsUrlFor!(route) },
    conn
  )
  const socket = new HermesGateway()
  try {
    await withTimeout(socket.connect(url), RECONNECT_ATTEMPT_TIMEOUT_MS, unsupported)
    if (socket.sessionWire !== 'canonical') {
      throw new Error(unsupported)
    }
    const target = owner.targetProfile || profile
    await recoverOnOwner(async <T>(method: string, params?: Record<string, unknown>) => {
      const response = await socket.request<T>(method, { ...params, profile: target })
      const name = (response as Snapshot)?.info?.profile_name
      if (name && name !== target) {
        throw new Error(changed)
      }
      return response
    }, action)
  } finally {
    socket.close()
  }
}

const inFlight = new Set<string>()
export function recoveryHandler(key: string, runtime: string | null | undefined, entries: QueuedPromptEntry[]) {
  const owner = knownOwnerForSession(key)
  const session = runtime || key
  const check = () => {
    if (
      !isSessionOwnerRoute(owner) ||
      !owner.connectionId ||
      !sessionOwnerOpenable(key, owner) ||
      !sessionOwnerMatchesRoute(knownOwnerForSession(key), owner)
    ) {
      throw new Error('Reopen this session on its original owner.')
    }
    if (session !== key && storedSessionIdForRuntimeId(session) !== key) {
      throw new Error(changed)
    }
    if (
      $sessions
        .get()
        .some(
          row =>
            sessionMatchesStoredId(row, key) &&
            ((row.connection_id && row.connection_id !== owner.connectionId) ||
              (row.profile && ![owner.profile, owner.targetProfile].includes(row.profile)))
        )
    ) {
      throw new Error(changed)
    }
    if ($attentionSessionIds.get().includes(key) || $workingSessionIds.get().includes(key)) {
      throw new Error(changed)
    }
  }
  return async (id: string, resume: boolean) => {
    check()
    const generation = entries.find(row => row.id === id)?.lostGeneration
    const queued = entries.some(entry => entry.serverStatus === 'queued')
    if (
      !isSessionOwnerRoute(owner) ||
      !id ||
      generation === undefined ||
      !Number.isSafeInteger(generation) ||
      generation < 0 ||
      !getQueuedPrompts(key).some(
        row => row.id === id && row.serverStatus === 'unknown' && row.lostGeneration === generation
      )
    ) {
      throw new Error(changed)
    }
    const token = JSON.stringify([owner.connectionId, owner.profile, session, id])
    if (inFlight.has(token)) {
      throw new Error('Recovery is already in progress.')
    }
    inFlight.add(token)
    try {
      // Local-only messages keep their normal drain path, not an extra check-in.
      const action = { session, id, generation, queued, resume: resume && (queued || entries.length === 1), check }
      await withoutDevice(owner, action)
    } catch (error) {
      // The pending fanout can remove the banner before a late failure or lost ACK arrives.
      if (!getQueuedPrompts(key).some(row => row.id === id)) {
        notify({
          kind: 'error',
          title: 'Recovery not confirmed',
          message: 'Check the latest turn in the original chat before sending anything else.'
        })
      }
      throw error
    } finally {
      inFlight.delete(token)
    }
  }
}
function assertUnchanged(before: Snapshot, after: Snapshot) {
  if (
    after.pending.length ||
    after.revision !== before.revision + 1 ||
    after.authority_epoch !== before.authority_epoch ||
    after.execution_generation !== before.execution_generation ||
    after.info.workspace !== before.info.workspace ||
    after.info.cwd !== before.info.cwd ||
    after.info.harness !== before.info.harness ||
    after.info.native_session_id !== before.info.native_session_id
  ) {
    throw new Error(changed)
  }
}
