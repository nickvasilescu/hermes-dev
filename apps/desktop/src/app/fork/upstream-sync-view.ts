// Fork-only (FORK.md): what the status bar's upstream-sync item shows, from the sync status the
// main process reports (electron/fork-sync.ts) and the daily sync job's live run. Pure, so the
// whole state table is unit-tested.
import type { CronJob } from '@/types/cron'

import type { ForkSyncStatus } from '../../../electron/fork-sync-types'

export const UPSTREAM_SYNC_JOB_NAME = 'Fork: upstream sync'

const OK_TRIGGER_STATUSES = new Set(['cancelled', 'delivery_queued', 'ok'])

/** User-facing failure text when a triggered sync run ended non-ok (e.g. `blocked_config`), or null. */
export function upstreamSyncTriggerError(
  job: null | Pick<CronJob, 'last_delivery_error' | 'last_error' | 'last_status'> | undefined
): null | string {
  const status = job?.last_status?.trim().toLowerCase()

  if (!status || OK_TRIGGER_STATUSES.has(status)) {
    return null
  }

  const raw = (status === 'delivery_failed' ? job?.last_delivery_error : job?.last_error) || job?.last_error || ''
  const cleaned = raw.replace(/^\[blocked_config(?::silent)?\]\s*/i, '').trim()

  return cleaned || status
}

/** A `running` state this old with no live job run is a crashed script, not progress. */
const STALE_RUNNING_MS = 90 * 60_000

export type UpstreamSyncKind = 'behind' | 'blocked' | 'hidden' | 'ready' | 'restart' | 'running'

export interface UpstreamSyncView {
  kind: UpstreamSyncKind
  label?: string
  title?: string
}

export interface UpstreamSyncInputs {
  jobRunning: boolean
  now: number
  status: ForkSyncStatus | null
}

const PHASES: Record<string, string> = {
  apply: 'merging and pushing',
  baseline: 're-running failures on plain upstream',
  guards: 'running code checks',
  install: 'installing dependencies',
  merge: 'merging',
  merged: 'merged, verifying next',
  pytest: 'running Python tests',
  tests: 'running desktop tests',
  typecheck: 'type-checking'
}

export function upstreamSyncView({ jobRunning, now, status }: UpstreamSyncInputs): UpstreamSyncView {
  if (!status?.supported) {
    return { kind: 'hidden' }
  }

  const updatedAt = status.updatedAt ? Date.parse(status.updatedAt) : 0
  const scriptRunning = status.state === 'running' && now - updatedAt < STALE_RUNNING_MS
  const behind = status.behind ?? 0

  if (jobRunning || scriptRunning) {
    const phase = status.state === 'running' && status.phase ? PHASES[status.phase] : undefined

    return {
      kind: 'running',
      label: 'Syncing upstream…',
      title: `Checking a merge of NousResearch/hermes-agent${phase ? `: ${phase}` : ''}. Click to watch.`
    }
  }

  if (status.state === 'ready') {
    return {
      kind: 'ready',
      label: 'Upstream ready',
      title: 'The upstream merge passed every check. Open the card and reply "merge" to apply it.'
    }
  }

  if (status.state === 'blocked') {
    return {
      kind: 'blocked',
      label: 'Upstream needs a look',
      title: `The upstream merge stopped${status.reason ? `: ${status.reason}` : ''}. Open the card for details.`
    }
  }

  if (status.restartNeeded) {
    return {
      kind: 'restart',
      label: 'Restart to apply',
      title: 'The checkout changed under this window (main process or dependencies). Click to restart the dev app.'
    }
  }

  if (behind > 0) {
    return {
      kind: 'behind',
      label: `Upstream · ${behind}`,
      title: `${behind} new commit${behind === 1 ? '' : 's'} from NousResearch/hermes-agent. Click to check a merge; a card lands in your Inbox.`
    }
  }

  return { kind: 'hidden' }
}
