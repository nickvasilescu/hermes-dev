// Fork-only (FORK.md): the upstream-sync item's controller. Dev runs from a fork checkout only;
// it hides itself everywhere else (and whenever `main` has every upstream commit). Drawn as a row
// in the redesigned rail's foot (upstream-sync-row.tsx) and as a status bar item.
//
//   Upstream · N        click: run the daily sync job now (trial merge + checks → Inbox card)
//   Syncing upstream…   click: open the job's live run
//   Upstream ready /    click: open the card (reply "merge" there to apply)
//   needs a look
//   Restart to apply    click: restart the dev app on the updated checkout
import { registry } from '@/contrib/registry'
import { getCronJobRuns, getCronJobs, triggerCronJob } from '@/hermes'
import { AlertCircle, GitFork, Loader2, RefreshCw } from '@/lib/icons'
import { host } from '@/sdk'
import { notify } from '@/store/notifications'
import type { CronJob } from '@/types/cron'

import { $upstreamSync } from './upstream-sync-store'
import {
  UPSTREAM_SYNC_JOB_NAME,
  upstreamSyncTriggerError,
  type UpstreamSyncView,
  upstreamSyncView
} from './upstream-sync-view'

const POLL_MS = 60_000
const POLL_RUNNING_MS = 10_000
const ITEM_ID = 'fork-upstream-sync'

const ICONS = {
  behind: <GitFork className="size-3" />,
  blocked: <AlertCircle className="size-3" />,
  ready: <GitFork className="size-3" />,
  restart: <RefreshCw className="size-3" />,
  running: <Loader2 className="size-3 animate-spin" />
}

async function findJob(): Promise<CronJob | undefined> {
  const jobs = await getCronJobs().catch(() => [] as CronJob[])

  return jobs.find(job => job.name === UPSTREAM_SYNC_JOB_NAME)
}

async function latestRunId(job: CronJob | undefined): Promise<null | string> {
  const runs = job ? await getCronJobRuns(job.id, 1).catch(() => []) : []

  return runs[0]?.id ?? null
}

export function installUpstreamSync(): () => void {
  const bridge = window.hermesDesktop?.forkSync

  if (!bridge) {
    return () => undefined
  }

  let disposed = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let unregister: (() => void) | undefined
  let starting = false
  let shown = ''

  const render = (view: UpstreamSyncView, job: CronJob | undefined) => {
    const key = JSON.stringify([view, job?.id])

    if (key === shown) {
      return
    }

    shown = key
    unregister?.()
    unregister = undefined

    if (view.kind === 'hidden') {
      $upstreamSync.set(null)

      return
    }

    const onSelect = () => {
      switch (view.kind) {
        case 'behind':
          return void startSync(job)
        case 'restart':
          return void bridge.restart().then(result => {
            if (!result.ok) {
              notify({ kind: 'error', message: result.error ?? 'Restart failed.' })
            }
          })
        default:
          // A result produced outside the job (the script run by hand) has no card yet: run the
          // job, which reuses the verified merge and files one.
          return void latestRunId(job).then(id => (id ? host.openSession(id) : startSync(job)))
      }
    }

    $upstreamSync.set({ onSelect, view })
    // The classic shell's status bar (and the redesign's, when opened) shows it too.
    unregister = registry.register({
      area: 'statusBar.right',
      data: {
        className:
          view.kind === 'ready'
            ? 'text-primary hover:text-primary'
            : view.kind === 'blocked'
              ? 'text-ds-warning'
              : undefined,
        icon: ICONS[view.kind],
        id: ITEM_ID,
        label: view.label,
        onSelect,
        title: view.title,
        toggleLabel: 'Upstream sync',
        variant: 'action'
      },
      id: ITEM_ID,
      order: 5,
      source: 'core'
    })
  }

  const refresh = async () => {
    if (disposed) {
      return
    }

    clearTimeout(timer)
    const [status, job] = await Promise.all([bridge.status().catch(() => null), findJob()])
    const jobRunning = starting || Boolean(job?.live_execution)
    const view = upstreamSyncView({ jobRunning, now: Date.now(), status })

    if (!disposed) {
      render(view, job)
      timer = setTimeout(() => void refresh(), view.kind === 'running' ? POLL_RUNNING_MS : POLL_MS)
    }
  }

  const startSync = async (job: CronJob | undefined) => {
    if (!job) {
      notify({
        kind: 'error',
        message: `No "${UPSTREAM_SYNC_JOB_NAME}" job found. FORK.md explains how to set it up.`
      })

      return
    }

    starting = true
    // The trigger request resolves only when the run ends; the poll tracks it meanwhile.
    void triggerCronJob(job.id)
      .then(result => {
        const failure = upstreamSyncTriggerError(result)

        if (failure) {
          notify({ kind: 'error', message: failure, title: 'Upstream sync failed' })
        }
      })
      .catch(error => notify({ kind: 'error', message: `Couldn't start the sync: ${String(error)}` }))
      .finally(() => {
        starting = false
        void refresh()
      })
    notify({
      kind: 'info',
      message: 'Checking the upstream merge (about 15 minutes). A card lands in your Inbox when it’s done.'
    })
    void refresh()
  }

  const onFocus = () => void refresh()
  window.addEventListener('focus', onFocus)
  void refresh()

  return () => {
    disposed = true
    clearTimeout(timer)
    window.removeEventListener('focus', onFocus)
    unregister?.()
    $upstreamSync.set(null)
  }
}
