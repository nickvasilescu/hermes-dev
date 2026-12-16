import { useStore } from '@nanostores/react'
import { replaceEqualDeep, useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useRef } from 'react'

import { COMPOSER_AREAS } from '@/app/chat/composer/contrib'
import { isDelegatedSubagent } from '@/app/chat/sidebar/portal/portal-branch-groups'
import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import { onGatewayEvent } from '@/contrib/events'
import { registry } from '@/contrib/registry'
import { isMissingRpcMethod } from '@/lib/gateway-rpc'
import { isBrowserHostedDesktop } from '@/lib/platform'
import { queryClient } from '@/lib/query-client'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $lastRoster } from '@/plugins/hermes-bots/data'
import { requestGatewayForAgent } from '@/store/gateway'
import { $connection, $gatewayState, $sessions, lineageAliases, sessionMatchesStoredId } from '@/store/session'
import { $workingSessionIds } from '@/store/session-states'
import { $sessionTriage, type SessionTriageRecord, sessionTriageState } from '@/store/session-triage'
import { rowTriageEntry } from '@/store/session-triage-sync'
import { isAuxiliaryWindow } from '@/store/windows'
import { $workThreads, type WorkThread, type WorkThreadRequest, type WorkThreadSnapshot } from '@/store/work-threads'
import type { SessionInfo } from '@/types/hermes'

import { WorkThreadLinks } from './links'
import { fileReportedWork } from './settle'
import { $t3Owner } from './t3-inbox'

interface SyncProps {
  refreshSessions: () => Promise<void>
}

const LIVE_POLL_MS = 3_000
const BUSY = new Set(['starting', 'queued', 'running'])
const FINISHED = new Set(['completed', 'failed', 'stopped', 'review', 'unknown'])
const FINISHED_LINK_SECONDS = 120
const isLive = (thread: WorkThread) =>
  BUSY.has(thread.state) || thread.state === 'blocked' || thread.state === 'unknown'

async function readThreads(connectionId: string, id: string, signal: AbortSignal): Promise<WorkThread[]> {
  const result = await requestGatewayForAgent<WorkThreadRequest['result']>(
    connectionId,
    'default',
    'session.work_threads',
    { session_id: id, profile: 'default' } satisfies WorkThreadRequest['params'],
    10_000,
    signal
  )
  return result.threads
}

function hasSharedAlias(row: SessionInfo, rows: SessionInfo[]) {
  const aliases = lineageAliases(row.id, rows)
  return rows.some(other => other !== row && aliases.some(alias => sessionMatchesStoredId(other, alias)))
}

function showLink(row: SessionInfo, thread: WorkThread, triage: SessionTriageRecord) {
  if (row.hidden || row.archived || isDelegatedSubagent(row)) {
    return false
  }
  if (thread.requested) {
    return true
  }
  const entry = triage[sessionRowKey(row)] ?? rowTriageEntry(row)
  const state = sessionTriageState(entry, { lastUserMessageAt: row.last_user_message_at }, Date.now())
  // The result remains clickable briefly after auto-settle. Never surface a snoozed item.
  return !state || (state === 'settled' && thread.reported && thread.state === 'completed' && thread.verified)
}

/** Only the session list may supply a card. In particular the dot map is keyed by bare id:
 *  never lend another owner's same-id row a worker's activity, or wake a filed chat. */
function projectThreads(
  connectionId: string,
  parentIds: string[],
  threads: WorkThread[],
  rows: SessionInfo[],
  triage: SessionTriageRecord
) {
  const next: WorkThreadSnapshot = { connectionId, parentIds, threads: [], working: [], blocked: [], interrupted: [] }
  const items: [WorkThread, SessionInfo][] = []
  const cutoff = Date.now() / 1000 - FINISHED_LINK_SECONDS
  const seen = new Set(parentIds)
  const missing = new Set<string>()
  for (const thread of threads) {
    const id = thread.session_id
    if (!id || seen.has(id)) {
      continue
    }
    const row = rows.find(
      candidate =>
        sessionMatchesStoredId(candidate, id) &&
        (candidate.connection_id || connectionId) === connectionId &&
        (candidate.profile || 'default') === thread.profile
    )
    const visible = thread.requested || isLive(thread) || (FINISHED.has(thread.state) && thread.updated_at > cutoff)
    if (!row) {
      if (visible) {
        missing.add(sessionRowKey({ id, profile: thread.profile, connection_id: connectionId }))
      }
      continue
    }
    const shared = hasSharedAlias(row, rows)
    if (!isDelegatedSubagent(row) && !shared) {
      items.push([thread, row])
    }
    if (!visible) {
      continue
    }
    if (seen.has(row.id) || !showLink(row, thread, triage)) {
      continue
    }
    seen.add(row.id)
    next.threads.push({ ...thread, session_id: row.id, title: row.title || thread.title })
    if (!shared) {
      if (BUSY.has(thread.state)) {
        next.working.push(row.id)
      }
      if (thread.state === 'unknown') {
        next.interrupted.push(row.id)
      }
      if (['blocked', 'review'].includes(thread.state) && thread.summary?.trim()) {
        next.blocked.push(row.id)
      }
    }
  }
  return { missing, next, items }
}

/** A worker can start before its durable row reaches session.list. Batch missing rows into
 *  a single refresh, retry once on a later snapshot, then leave pagination to normal sync. */
function needsRefresh(missing: Set<string>, retryAt: Map<string, number>, snapshotAt: number) {
  for (const id of retryAt.keys()) {
    if (!missing.has(id)) {
      retryAt.delete(id)
    }
  }
  let refresh = false
  for (const id of missing) {
    const retry = retryAt.get(id)
    if (retry === undefined || retry <= snapshotAt) {
      retryAt.set(id, retry === undefined ? snapshotAt + LIVE_POLL_MS : Infinity)
      refresh = true
    }
  }
  return refresh
}

export function WorkThreadSync({ refreshSessions }: SyncProps) {
  const connection = useStore($connection)
  const gatewayState = useStore($gatewayState)
  const roster = useStore($lastRoster)
  if (
    !window.hermesDesktop ||
    isBrowserHostedDesktop() ||
    isAuxiliaryWindow() ||
    !(
      connection?.mode === 'local' ||
      (connection?.mode === 'remote' &&
        connection.remoteKind === 'ssh' &&
        connection.connectionId &&
        connection.connectionId !== 'local')
    ) ||
    gatewayState !== 'open'
  ) {
    return null
  }
  const connectionId = connection.mode === 'local' ? 'local' : connection.connectionId!
  const parent = roster.find(
    bot =>
      (bot.route?.targetProfile || bot.targetProfile || bot.name) === 'default' &&
      (bot.route?.connectionId || bot.connectionId || (bot.remoteSource ? '' : 'local')) === connectionId &&
      !bot.sourceMissing &&
      !bot.ghost &&
      !bot.retained &&
      !bot.unserved
  )?.canonical_session
  const id = parent?.id || parent?.resolved_id
  return id ? (
    <OwnerWorkThreads
      connectionId={connectionId}
      id={id}
      key={JSON.stringify([connectionId, id])}
      refreshSessions={refreshSessions}
      tip={parent?.resolved_id}
    />
  ) : null
}

interface OwnerProps extends SyncProps {
  connectionId: string
  id: string
  tip?: string
}

function OwnerWorkThreads({ connectionId, id, tip, refreshSessions }: OwnerProps) {
  useEffect(() => {
    const route = { connectionId, id: tip || id }
    $t3Owner.set(route)
    return () => {
      if ($t3Owner.get() === route) {
        $t3Owner.set(null)
      }
    }
  }, [connectionId, id, tip])
  const includesParent = useCallback(
    (ids: readonly string[]) => ids.includes(id) || Boolean(tip && ids.includes(tip)),
    [id, tip]
  )
  const active = useStoreSelector($workingSessionIds, includesParent)
  const { data, dataUpdatedAt, isError, refetch } = useQuery(
    {
      queryKey: ['work-threads', connectionId, 'default', id],
      queryFn: ({ signal }) => readThreads(connectionId, id, signal),
      refetchInterval: ({ state }) => {
        if (isMissingRpcMethod(state.error)) {
          return false
        }
        return !state.error && (active || state.data?.some(isLive)) ? LIVE_POLL_MS : 20_000
      },
      refetchOnWindowFocus: query => !isMissingRpcMethod(query.state.error),
      refetchOnReconnect: false,
      staleTime: 0,
      gcTime: 0,
      retry: false
    },
    queryClient
  )
  // The tool result is only an invalidation. Never create a card from its payload.
  useEffect(
    () =>
      onGatewayEvent('tool.complete', event => {
        if (
          event.type === 'tool.complete' &&
          event.payload &&
          'name' in event.payload &&
          event.payload.name === 'work_thread' &&
          event.session_id &&
          includesParent([event.session_id]) &&
          !isError &&
          (!event.connectionId || event.connectionId === connectionId) &&
          (!event.profile || event.profile === 'default')
        ) {
          void refetch()
        }
      }),
    [connectionId, includesParent, isError, refetch]
  )
  // A short handoff can start and finish between two polls. Check before slowing back down.
  useEffect(
    () =>
      $workingSessionIds.listen((ids, previous) => {
        if (!isError && previous && includesParent(previous) && !includesParent(ids)) {
          void refetch()
        }
      }),
    [includesParent, isError, refetch]
  )
  const rows = useStore($sessions)
  const triage = useStore($sessionTriage)
  const retryAt = useRef(new Map<string, number>())
  useEffect(() => {
    const { missing, next, items } = projectThreads(
      connectionId,
      tip ? [id, tip] : [id],
      isError ? [] : (data ?? []),
      rows,
      triage
    )
    $workThreads.set(replaceEqualDeep($workThreads.get(), next.threads.length ? next : null))
    fileReportedWork(connectionId, items, rows)
    if (!isError && needsRefresh(missing, retryAt.current, dataUpdatedAt)) {
      void refreshSessions().catch(() => undefined)
    }
  }, [connectionId, data, dataUpdatedAt, id, isError, refreshSessions, rows, tip, triage])
  useEffect(() => () => $workThreads.set(null), [])
  useEffect(
    () =>
      registry.register({
        area: COMPOSER_AREAS.top,
        id: 'fork.work-threads',
        source: 'core',
        render: () => <WorkThreadLinks />
      }),
    []
  )
  return null
}
