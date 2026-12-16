import { describe, expect, it } from 'vitest'

import { upstreamSyncTriggerError, upstreamSyncView } from './upstream-sync-view'

const NOW = Date.parse('2026-12-10T12:00:00Z')
const minutesAgo = (m: number) => new Date(NOW - m * 60_000).toISOString()

describe('upstreamSyncView', () => {
  it('hides outside a fork dev run and when main has every upstream commit', () => {
    expect(upstreamSyncView({ jobRunning: false, now: NOW, status: null }).kind).toBe('hidden')
    expect(upstreamSyncView({ jobRunning: false, now: NOW, status: { supported: false, behind: 9 } }).kind).toBe(
      'hidden'
    )
    expect(
      upstreamSyncView({ jobRunning: false, now: NOW, status: { supported: true, behind: 0, state: 'applied' } }).kind
    ).toBe('hidden')
  })

  it('offers a check while behind, with the count', () => {
    const view = upstreamSyncView({
      jobRunning: false,
      now: NOW,
      status: { supported: true, behind: 60, state: 'idle' }
    })

    expect(view).toMatchObject({ kind: 'behind', label: 'Upstream · 60' })
    expect(view.title).toContain('60 new commits')
  })

  it('shows progress while the job or the script runs, naming the phase', () => {
    expect(
      upstreamSyncView({ jobRunning: true, now: NOW, status: { supported: true, behind: 3, state: 'idle' } }).kind
    ).toBe('running')

    const view = upstreamSyncView({
      jobRunning: false,
      now: NOW,
      status: { supported: true, behind: 3, phase: 'tests', state: 'running', updatedAt: minutesAgo(5) }
    })

    expect(view.kind).toBe('running')
    expect(view.title).toContain('running desktop tests')
  })

  it('treats a long-silent running state with no live job as stale', () => {
    const view = upstreamSyncView({
      jobRunning: false,
      now: NOW,
      status: { supported: true, behind: 3, phase: 'tests', state: 'running', updatedAt: minutesAgo(200) }
    })

    expect(view.kind).toBe('behind')
  })

  it('points at the card when a merge is ready or blocked', () => {
    expect(
      upstreamSyncView({ jobRunning: false, now: NOW, status: { supported: true, behind: 3, state: 'ready' } }).kind
    ).toBe('ready')

    const blocked = upstreamSyncView({
      jobRunning: false,
      now: NOW,
      status: { reason: 'conflict', supported: true, behind: 3, state: 'blocked' }
    })

    expect(blocked.kind).toBe('blocked')
    expect(blocked.title).toContain('conflict')
  })

  it('asks for a restart once an applied merge changed the main process', () => {
    expect(
      upstreamSyncView({
        jobRunning: false,
        now: NOW,
        status: { restartNeeded: true, supported: true, behind: 0, state: 'applied' }
      }).kind
    ).toBe('restart')
  })
})

describe('upstreamSyncTriggerError', () => {
  it('returns null for ok, queued, cancelled, or missing statuses', () => {
    expect(upstreamSyncTriggerError(null)).toBeNull()
    expect(upstreamSyncTriggerError({ last_status: null })).toBeNull()
    expect(upstreamSyncTriggerError({ last_status: 'ok' })).toBeNull()
    expect(upstreamSyncTriggerError({ last_status: 'delivery_queued' })).toBeNull()
    expect(upstreamSyncTriggerError({ last_status: 'cancelled' })).toBeNull()
  })

  it('strips blocked_config markers and surfaces the reason', () => {
    expect(
      upstreamSyncTriggerError({
        last_error: '[blocked_config:silent] provider credential missing: No access token found.',
        last_status: 'blocked_config'
      })
    ).toBe('provider credential missing: No access token found.')

    expect(
      upstreamSyncTriggerError({
        last_error: '[blocked_config] missing key',
        last_status: 'blocked_config'
      })
    ).toBe('missing key')
  })

  it('surfaces delivery errors and falls back to the status when no error detail is recorded', () => {
    expect(
      upstreamSyncTriggerError({
        last_delivery_error: 'inbox unreachable',
        last_error: null,
        last_status: 'delivery_failed'
      })
    ).toBe('inbox unreachable')

    expect(upstreamSyncTriggerError({ last_error: null, last_status: 'error' })).toBe('error')
  })
})
