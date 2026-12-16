import { requestGatewayForAgent } from '@/store/gateway'
import type { AgentProfileRoute } from '@/store/profile'
import { releaseSessionOwnerHold } from '@/store/session-owner-holds'
import { broadcastSessionsChanged } from '@/store/session-sync'
import type { SessionCreateResponse } from '@/types/hermes'

import type { ClientSessionState } from '../../../types'

import { markSessionCreatedThisRun } from './created-this-run'
import { applyNewSessionTitle } from './new-session-title'
import { type PreparedPendingProjectCreate, settlePendingProjectAfterCreate } from './pending-project-create'
import { backgroundRuntimeOptions, runtimeOwner } from './runtime-owner'
import { applyRuntimeInfo, upsertOptimisticSession } from './utils'

type RequestGateway = <T>(method: string, params?: Record<string, unknown>) => Promise<T>

/**
 * The user moved to a DIFFERENT chat while `session.create` ran. Two ways to settle the chat it
 * minted: a caller that cannot follow it off screen closes it (`closeDriftedCreate`); a new chat's
 * first send keeps it and finishes in the background (`publishBackgroundNewChat`), so pressing
 * Enter and moving on never loses the words.
 */

/** Close the minted session on the backend that minted it: the ambient socket is a different
 *  machine/profile for a routed create and would 4001 while the orphan lives on there. */
export async function closeDriftedCreate(
  drift: string,
  created: SessionCreateResponse,
  stored: null | string,
  route: AgentProfileRoute | null,
  requestGateway: RequestGateway
): Promise<null> {
  console.warn('[submit-drift-abort]', drift, { phase: 'mid-create' })

  const params = { session_id: created.session_id }

  await (
    route
      ? requestGatewayForAgent(route.connectionId, route.profile, 'session.close', params)
      : requestGateway('session.close', params)
  ).catch(() => undefined)

  if (stored) {
    releaseSessionOwnerHold(stored)
  }

  return null
}

export interface BackgroundNewChat {
  created: SessionCreateResponse
  ensureSessionState: (sessionId: string, storedSessionId?: string | null) => ClientSessionState
  pendingProject: PreparedPendingProjectCreate | null
  preview: null | string
  profile: string
  requestGateway: RequestGateway
  route: AgentProfileRoute | null
  stored: string
  updateSessionState: (
    sessionId: string,
    updater: (state: ClientSessionState) => ClientSessionState,
    storedSessionId?: string | null
  ) => ClientSessionState
}

/**
 * Publish a new chat whose view the user already left: its sidebar row, runtime binding and owner,
 * like a session tile's create. Never the view: no navigation, no selection, no composer or cwd
 * publish, so the chat the user moved to stays exactly as they opened it. Returns the runtime id.
 */
export async function publishBackgroundNewChat(chat: BackgroundNewChat): Promise<string> {
  const { created, route, stored } = chat

  console.info('[new-chat-send-background]', { stored })
  markSessionCreatedThisRun(stored)
  chat.ensureSessionState(created.session_id, stored)
  upsertOptimisticSession(created, stored, null, chat.preview?.trim() || null, null, undefined, route)
  settlePendingProjectAfterCreate(chat.pendingProject, stored)

  const owner = runtimeOwner(route, chat.profile)
  const runtimeInfo = applyRuntimeInfo(created.info, backgroundRuntimeOptions(route, chat.profile))
  const runtimeStartedAt = Date.now()

  chat.updateSessionState(
    created.session_id,
    state => ({ ...state, ...(runtimeInfo ?? {}), owner: owner ?? state.owner, runtimeStartedAt }),
    stored
  )
  broadcastSessionsChanged()
  await applyNewSessionTitle(created.session_id, stored, route, chat.requestGateway)

  return created.session_id
}
