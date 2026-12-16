// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type * as HermesModule from '@/hermes'
import type * as NotificationsModule from '@/store/notifications'
import type { CronJob } from '@/types/cron'

const getCronJobs = vi.fn<() => Promise<CronJob[]>>()
const getCronJobRuns = vi.fn()
const triggerCronJob = vi.fn<(jobId: string) => Promise<CronJob>>()
const notify = vi.fn()

vi.mock('@/hermes', async importOriginal => {
  const actual = await importOriginal<typeof HermesModule>()

  return {
    ...actual,
    getCronJobRuns: (...args: unknown[]) => getCronJobRuns(...args),
    getCronJobs: () => getCronJobs(),
    triggerCronJob: (jobId: string) => triggerCronJob(jobId)
  }
})

vi.mock('@/store/notifications', async importOriginal => {
  const actual = await importOriginal<typeof NotificationsModule>()

  return {
    ...actual,
    notify: (...args: unknown[]) => notify(...args)
  }
})

import { installUpstreamSync } from './upstream-sync-item'
import { $upstreamSync } from './upstream-sync-store'
import { UPSTREAM_SYNC_JOB_NAME } from './upstream-sync-view'

describe('installUpstreamSync', () => {
  const status = vi.fn()
  let dispose: (() => void) | undefined

  beforeEach(() => {
    vi.clearAllMocks()
    status.mockResolvedValue({ behind: 12, state: 'idle', supported: true })
    getCronJobs.mockResolvedValue([
      {
        enabled: true,
        id: 'sync-job-1',
        name: UPSTREAM_SYNC_JOB_NAME
      }
    ])
    getCronJobRuns.mockResolvedValue([])
    Object.defineProperty(window, 'hermesDesktop', {
      configurable: true,
      value: {
        forkSync: {
          restart: vi.fn().mockResolvedValue({ ok: true }),
          status
        }
      }
    })
  })

  afterEach(() => {
    dispose?.()
    dispose = undefined
  })

  it('notifies the user with an error toast when the triggered sync job ends blocked_config', async () => {
    triggerCronJob.mockResolvedValue({
      enabled: true,
      id: 'sync-job-1',
      last_error: '[blocked_config:silent] provider credential missing: No access token found.',
      last_status: 'blocked_config',
      name: UPSTREAM_SYNC_JOB_NAME
    })

    dispose = installUpstreamSync()
    await vi.waitFor(() => expect($upstreamSync.get()?.view.kind).toBe('behind'))

    $upstreamSync.get()?.onSelect()

    await vi.waitFor(() =>
      expect(notify).toHaveBeenCalledWith({
        kind: 'error',
        message: 'provider credential missing: No access token found.',
        title: 'Upstream sync failed'
      })
    )
  })

  it('does not emit an error toast when the triggered sync finishes ok', async () => {
    triggerCronJob.mockResolvedValue({
      enabled: true,
      id: 'sync-job-1',
      last_error: null,
      last_status: 'ok',
      name: UPSTREAM_SYNC_JOB_NAME
    })

    dispose = installUpstreamSync()
    await vi.waitFor(() => expect($upstreamSync.get()?.view.kind).toBe('behind'))

    $upstreamSync.get()?.onSelect()

    await vi.waitFor(() => expect(triggerCronJob).toHaveBeenCalledWith('sync-job-1'))
    await Promise.resolve()

    expect(notify).not.toHaveBeenCalledWith(expect.objectContaining({ kind: 'error' }))
  })
})
