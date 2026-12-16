import type {
  WorkspaceParams,
  WorkspaceResult,
  WorkspaceTarget,
  WorkspaceTargetsResult,
  WorkspaceUsageResult
} from '@hermes/shared'
import { useStore } from '@nanostores/react'

import { useRouterLocation } from '@/app/contrib/frozen-location'
import { routeSessionId } from '@/app/routes'
import { useStoreSelector } from '@/lib/use-session-slice'

import { $cloudBindings } from './cloud-bindings'
import { requestGatewayForAgent } from './gateway'
import { isReadOnlyRuntimeId } from './read-only-transcript'
import { $focusedSessionIsTile, $focusedStoredSessionId } from './session-focus'
import { $focusedRuntimeId, $sessionStates, requestForOwnedSession } from './session-states'

/** null = host, undefined = unresolved (neither host nor guest). A cached project path is
 * not a binding: the route, selection and previous runtime can all change at different times. */
export function useSessionWorkspace(sessionId: string | null, storedId: string | null, tile: boolean) {
  const location = useRouterLocation()
  const routed = !tile && location ? routeSessionId(location.location.pathname) : null
  const boundId = useStoreSelector($sessionStates, states => (sessionId ? states[sessionId]?.storedSessionId : null))
  const binding = useStoreSelector($cloudBindings, bindings => (sessionId ? bindings.get(sessionId) : undefined))

  return resolveSessionWorkspace(sessionId, storedId, routed, boundId, binding)
}

/** Imperative actions must pass the same receipt and identity checks as the mounted panes. */
export function resolveSessionWorkspace(
  sessionId: string | null,
  storedId: string | null,
  routed: string | null,
  boundId: string | null | undefined,
  binding: { backend: string | null; confirmed: boolean } | undefined
) {
  if (routed && routed !== storedId) {
    return undefined
  }

  if (!storedId && !sessionId) {
    return null // Fresh draft.
  }

  if (!sessionId || !storedId || boundId !== storedId || isReadOnlyRuntimeId(sessionId) || !binding?.confirmed) {
    return undefined
  }

  return binding.backend ? { backend: binding.backend, sessionId } : null
}

export function useCloudSession() {
  return useSessionWorkspace(
    useStore($focusedRuntimeId),
    useStore($focusedStoredSessionId),
    useStore($focusedSessionIsTile)
  )
}

export async function getCloudTarget(
  cwd: string,
  profile: string,
  connectionId?: string | null
): Promise<WorkspaceTarget | null> {
  if (!cwd) {
    return null
  }

  try {
    const { targets } = await requestGatewayForAgent<WorkspaceTargetsResult>(
      connectionId ?? null,
      profile,
      'workspace.targets',
      { cwd, profile }
    )
    const target = targets.length === 1 ? targets[0] : null

    return target?.backend && target.backend !== 'local' && target.base && target.repository ? target : null
  } catch {
    // Older and non-native gateways do not offer cloud execution.
    return null
  }
}

export function cloudUsage(profile: string, connectionId: string | null) {
  return requestGatewayForAgent<WorkspaceUsageResult>(connectionId, profile, 'workspace.usage', { profile })
}

async function rejectUnowned<T>(): Promise<T> {
  throw new Error('Cloud session owner unavailable')
}

export async function cloudRequest(sessionId: string, params: Omit<WorkspaceParams, 'session_id' | 'profile'>) {
  const binding = $cloudBindings.get().get(sessionId)
  if (!binding?.confirmed || !binding.backend) {
    throw new Error('Cloud session is not attached')
  }

  // No ambient gateway, query-cache retention, optimistic writes, or retries on loss.
  return requestForOwnedSession<WorkspaceResult>(
    sessionId,
    rejectUnowned,
    'session.workspace',
    { ...params, session_id: sessionId },
    180_000
  )
}
