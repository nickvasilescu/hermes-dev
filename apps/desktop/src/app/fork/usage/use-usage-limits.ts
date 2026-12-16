// Fork-only (FORK.md): the Usage page's and rail row's one read of subscription limits. It asks for
// the same `model.options` catalog the model picker reads (gateway first, REST fallback), on its own
// query key so its polling never drives the picker's cache, and for the other AI apps on this Mac
// through Electron (`hermesDesktop.usageSources`, electron/usage-sources.ts).
import type { ModelOptionsResult } from '@hermes/shared'
import { useStore } from '@nanostores/react'
import { useQuery } from '@tanstack/react-query'
import { useCallback, useEffect, useState } from 'react'

import type { HermesGateway } from '@/hermes'
import { requestModelOptions } from '@/lib/model-options'
import { queryClient } from '@/lib/query-client'
import { MINUTE } from '@/lib/time'
import { $activeConnectionId } from '@/store/connections'
import { $gateway } from '@/store/gateway'
import { $activeGatewayProfile } from '@/store/profile'

import type { UsageSourceResult } from '../../../../electron/usage-sources-types'

import { buildUsageLimitsView, type UsageLimitsView } from './usage-limits-view'

/** While the Usage page is open. The backend refetches a provider's usage at most every 2 minutes. */
const POLL_PAGE_MS = 2 * MINUTE
/** The rail row alone: often enough to warn before a wall, rarely enough to cost nothing. */
const POLL_RAIL_MS = 5 * MINUTE
/** The catalog answers from the backend's usage cache and refreshes it in the background (a cache
 *  older than 15 minutes answers with no windows at all), so one more look this much later picks
 *  up the fresh numbers. */
const SETTLE_MS = 6_000

export function usageLimitsQueryKey(profile: string, connectionId: null | string) {
  return ['fork-usage-limits', profile.trim() || 'default', connectionId ?? ''] as const
}

/** Apps on this machine: one entry whichever backend or profile the window is on. */
export const USAGE_SOURCES_QUERY_KEY = ['fork-usage-sources'] as const

/** Electron caches each app's answer for 90 seconds; `force` (Refresh) asks the apps again now. A
 *  window without the bridge (browser, older preload) has no other apps to show. */
async function readUsageSources(force: boolean): Promise<UsageSourceResult[]> {
  const bridge = window.hermesDesktop?.usageSources

  return bridge ? await bridge.read({ force }).catch(() => []) : []
}

export interface UsageLimitsState {
  view: UsageLimitsView
  /** First load, nothing to show yet. */
  loading: boolean
  /** A read is in flight. */
  refreshing: boolean
  error: null | string
  updatedAt: null | number
  now: number
  refresh: () => void
}

function useMinuteClock(): number {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), MINUTE)

    return () => window.clearInterval(timer)
  }, [])

  return now
}

/** `page`: the Usage page is showing (faster poll); otherwise the rail row's background read. */
export function useUsageLimits(page = false): UsageLimitsState {
  const profile = useStore($activeGatewayProfile)
  const connectionId = useStore($activeConnectionId)
  const clockNow = useMinuteClock()
  // Bumped by Refresh: each bump (and each new profile/connection) schedules one more look.
  const [lookToken, setLookToken] = useState(0)
  const queryKey = usageLimitsQueryKey(profile, connectionId)

  // The app's one client, named outright: the rail row also renders in trees with no provider.
  const query = useQuery(
    {
      queryKey,
      queryFn: (): Promise<ModelOptionsResult> =>
        requestModelOptions({ gateway: ($gateway.get() as HermesGateway | null) ?? undefined, profile }),
      refetchInterval: page ? POLL_PAGE_MS : POLL_RAIL_MS,
      refetchOnWindowFocus: true,
      staleTime: MINUTE
    },
    queryClient
  )

  const sources = useQuery(
    {
      queryKey: USAGE_SOURCES_QUERY_KEY,
      queryFn: () => readUsageSources(false),
      refetchInterval: page ? POLL_PAGE_MS : POLL_RAIL_MS,
      refetchOnWindowFocus: true,
      staleTime: MINUTE
    },
    queryClient
  )

  const { refetch } = query
  const scope = queryKey.join('\0')

  // A reader that arrives (or whose profile changes) reads through the query's own mount fetch,
  // then looks once more after the background refresh that read started has landed: a usage
  // cache gone cold answers empty the first time.
  useEffect(() => {
    const timer = window.setTimeout(() => void refetch(), SETTLE_MS)

    return () => window.clearTimeout(timer)
  }, [refetch, scope, lookToken])

  const refresh = useCallback(() => {
    void refetch()
    void queryClient.fetchQuery({
      queryFn: () => readUsageSources(true),
      queryKey: USAGE_SOURCES_QUERY_KEY,
      staleTime: 0
    })
    setLookToken(token => token + 1)
  }, [refetch])

  // A fresh answer re-reads the clock too, so a reset that just passed drops out at once.
  const now = Math.max(clockNow, query.dataUpdatedAt || 0)
  const error = query.error ? (query.error instanceof Error ? query.error.message : String(query.error)) : null

  return {
    error,
    loading: query.isPending,
    now,
    refresh,
    refreshing: query.isFetching || sources.isFetching,
    updatedAt: query.dataUpdatedAt || null,
    view: buildUsageLimitsView(query.data, now, sources.data)
  }
}
