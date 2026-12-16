import { useStore } from '@nanostores/react'
import { useEffect, useMemo } from 'react'

import type { SessionInfo } from '@/hermes'
import { $autoSettleLocal, $autoSettleWrites, autoSettleAllowed, confirmAutoSettleWrites } from '@/store/chat-auto-settle'
import { $folderBranches, chatBranchOf, refreshFolderBranches } from '@/store/chat-branches'
import {
  $prAutoSettled,
  applyPrAutoSettle,
  PR_WATCH_INTERVAL_MS,
  type PrSettleFacts,
  prWatchLookups,
  refreshWatchedPullRequests
} from '@/store/pr-auto-settle'
import {
  $prSettleConfigs,
  loadPrSettleConfig,
  prCloseSettles,
  prSettleScopeKey,
  prSettleScopeOfRow
} from '@/store/pr-settle-config'
import { $prBranchBySession, $pullRequestsByBranch } from '@/store/pull-requests'
import { $sessionDotStateById } from '@/store/session-dot-state'
import { $sessionTriage } from '@/store/session-triage'
import { $renamedBranches, rowBranch } from '@/store/worktree-branch-names'

import { isDelegatedSubagent } from './portal/portal-branch-groups'

// The watcher checks often so a new repo is asked within a minute; the per-repo gate in
// refreshWatchedPullRequests keeps the gh calls at one per repo per PR_WATCH_INTERVAL_MS.
const WATCH_TICK_MS = PR_WATCH_INTERVAL_MS / 5

/**
 * Settles chats whose PR merged or closed (store/pr-auto-settle.ts), and keeps the PR store fresh
 * for the inbox chats that could still move. Re-plans whenever a fact the plan reads changes.
 */
export function usePrAutoSettle(all: readonly SessionInfo[]): void {
  const prs = useStore($pullRequestsByBranch)
  const stamps = useStore($prBranchBySession)
  const renamed = useStore($renamedBranches)
  const dots = useStore($sessionDotStateById)
  const triage = useStore($sessionTriage)
  const configs = useStore($prSettleConfigs)
  const folders = useStore($folderBranches)
  const autoSettleWrites = useStore($autoSettleWrites)
  const autoSettleLocal = useStore($autoSettleLocal)

  const rows = useMemo(() => all.filter(row => !row.cloud_workspace && !row.hidden && !isDelegatedSubagent(row)), [all])

  useEffect(() => confirmAutoSettleWrites(all), [all])
  const cwds = JSON.stringify([...new Set(rows.map(row => row.cwd?.trim()).filter(Boolean))].sort())

  const scopes = useMemo(() => {
    const byKey = new Map(rows.map(row => [prSettleScopeKey(prSettleScopeOfRow(row)), prSettleScopeOfRow(row)]))

    return [...byKey.values()]
  }, [rows])

  useEffect(() => {
    for (const scope of scopes) {
      if (!configs[prSettleScopeKey(scope)]) {
        void loadPrSettleConfig(scope)
      }
    }
  }, [configs, scopes])

  const facts = useMemo<Omit<PrSettleFacts, 'memo' | 'now'>>(
    () => ({
      branchOf: row =>
        chatBranchOf(row, rowBranch({ cwd: row.cwd, git_branch: null }, renamed), folders).branch ?? undefined,
      dots,
      prs,
      rootOf: row => chatBranchOf(row, undefined, folders).root,
      rows,
      // A chat set to Auto-settle ▸ Never stays put, whatever the profile's rule says.
      settles: row =>
        autoSettleAllowed(row, autoSettleWrites, autoSettleLocal)
          ? prCloseSettles(configs[prSettleScopeKey(prSettleScopeOfRow(row))])
          : false,
      stamps,
      triage
    }),
    [autoSettleLocal, autoSettleWrites, configs, dots, folders, prs, renamed, rows, stamps, triage]
  )

  useEffect(() => {
    const folderList = JSON.parse(cwds) as string[]
    const tick = () => void refreshFolderBranches(folderList)

    tick()
    const timer = window.setInterval(tick, WATCH_TICK_MS)

    return () => window.clearInterval(timer)
  }, [cwds])

  useEffect(() => {
    applyPrAutoSettle({ ...facts, memo: $prAutoSettled.get(), now: Date.now() })
  }, [facts])

  const lookups = JSON.stringify(prWatchLookups({ ...facts, now: Date.now() }))

  useEffect(() => {
    const byRepo = JSON.parse(lookups) as Record<string, string[]>

    if (!Object.keys(byRepo).length) {
      return
    }

    const tick = () => {
      if (document.visibilityState !== 'hidden') {
        void refreshWatchedPullRequests(byRepo)
      }
    }

    tick()
    const timer = window.setInterval(tick, WATCH_TICK_MS)
    window.addEventListener('focus', tick)

    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', tick)
    }
  }, [lookups])
}
