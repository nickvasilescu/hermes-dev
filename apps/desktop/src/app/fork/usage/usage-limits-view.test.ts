import type { ModelOptionProvider, ModelOptionsResult } from '@hermes/shared'
import { describe, expect, it } from 'vitest'

import { DAY, HOUR, MINUTE } from '@/lib/time'

import type { UsageSourceResult } from '../../../../electron/usage-sources-types'

import { buildUsageLimitsView, formatResetsIn, headlineTone, paceOf, windowLengthMs } from './usage-limits-view'

const NOW = Date.parse('2026-12-10T12:00:00Z')
const iso = (offsetMs: number) => new Date(NOW + offsetMs).toISOString()

const row = (fields: Partial<ModelOptionProvider> & Pick<ModelOptionProvider, 'slug'>): ModelOptionProvider => ({
  authenticated: true,
  name: fields.slug,
  ...fields
})

const options = (...providers: ModelOptionProvider[]): ModelOptionsResult => ({ providers })

describe('buildUsageLimitsView', () => {
  it('turns a single login’s windows into what is left, keeping the backend’s order', () => {
    const view = buildUsageLimitsView(
      options(
        row({
          slug: 'openai-codex',
          name: 'ChatGPT or Codex Subscription',
          usage: {
            windows: [
              { label: 'Session', used_percent: 30, resets_at: iso(2 * HOUR), scope: 'account' },
              { label: 'Weekly', used_percent: 5, resets_at: iso(4 * DAY), scope: 'account' }
            ]
          }
        })
      ),
      NOW
    )

    expect(view.providers).toHaveLength(1)
    const [account] = view.providers[0].accounts
    expect(account.label).toBe('')
    expect(account.state).toBe('ready')
    expect(account.windows.map(w => [w.label, w.remaining])).toEqual([
      ['Session', 70],
      ['Weekly', 95]
    ])
    // 2h of a 5h session still ahead = 40% of the window left.
    expect(account.windows[0].timeLeft).toBe(40)
    expect(view.headline?.window.label).toBe('Session')
  })

  it('keeps a pool’s accounts apart and never averages them', () => {
    const view = buildUsageLimitsView(
      options(
        row({
          slug: 'anthropic',
          name: 'Anthropic',
          usage: {
            accounts: [
              {
                id: 'fp:a',
                label: 'work',
                state: 'ready',
                windows: [{ label: 'Current week', used_percent: 68, resets_at: iso(DAY), scope: 'account' }]
              },
              { id: 'fp:b', label: '', state: 'limited', resets_at: iso(3 * HOUR), windows: [] },
              { id: 'fp:c', label: 'old', state: 'ready', windows: [] }
            ]
          }
        })
      ),
      NOW
    )

    const accounts = view.providers[0].accounts
    expect(accounts.map(a => [a.label, a.state])).toEqual([
      ['work', 'ready'],
      ['Account 2', 'limited'],
      // A "ready" row with nothing to show is not known to be ready.
      ['old', 'unknown']
    ])
    expect(accounts[1].resetMs).toBe(NOW + 3 * HOUR)
    expect(view.limitedCount).toBe(1)
    expect(headlineTone(view)).toBe('danger')
  })

  it('drops a window whose reset already passed instead of showing stale usage', () => {
    const view = buildUsageLimitsView(
      options(
        row({
          slug: 'openai-codex',
          usage: {
            windows: [
              { label: 'Session', used_percent: 100, resets_at: iso(-MINUTE) },
              { label: 'Weekly', used_percent: 40, resets_at: iso(DAY) }
            ]
          }
        })
      ),
      NOW
    )

    expect(view.providers[0].accounts[0].windows.map(w => w.label)).toEqual(['Weekly'])
  })

  it('names signed-in providers that report no limits, and skips local, custom and signed-out rows', () => {
    const view = buildUsageLimitsView(
      options(
        row({ slug: 'nous', name: 'Nous Portal' }),
        row({ slug: 'xai-oauth', name: 'xAI Grok OAuth' }),
        row({ slug: 'llamacpp', name: 'Local', auth_type: 'local' }),
        row({ slug: 'custom:box', name: 'My box', is_user_defined: true }),
        row({ slug: 'openrouter', name: 'OpenRouter', authenticated: false })
      ),
      NOW
    )

    expect(view.providers).toEqual([])
    expect(view.silent).toEqual(['Nous Portal', 'xAI Grok OAuth'])
    expect(view.headline).toBeNull()
    expect(headlineTone(view)).toBeNull()
  })

  it('reads a window plan’s gauges as windows', () => {
    const view = buildUsageLimitsView(
      options(
        row({
          slug: 'nous',
          name: 'Nous Portal',
          plan_usage: {
            kind: 'usage_window',
            plan: 'Plus',
            gauges: [
              { label: 'day', left_fraction: 0.25, style: 'bar', resets_at_ms: NOW + 6 * HOUR, scope: 'all' },
              { label: 'top_tier', left_fraction: 0.9, style: 'bar', scope: 'top_tier', title: 'Large models' }
            ]
          }
        })
      ),
      NOW
    )

    const provider = view.providers[0]
    expect(provider.plan).toBe('Plus')
    expect(provider.accounts[0].windows.map(w => [w.label, w.remaining, w.scope, w.timeLeft])).toEqual([
      ['Today', 25, 'account', 25],
      ['Large models', 90, 'model', null]
    ])
  })

  it('lists the default provider first and counts a pool-wide cooldown as limited', () => {
    const view = buildUsageLimitsView(
      options(
        row({ slug: 'openrouter', limit: { scope: 'account', resets_at: iso(HOUR) } }),
        row({
          slug: 'anthropic',
          is_current: true,
          usage: { windows: [{ label: 'Current session', used_percent: 85, resets_at: iso(HOUR) }] }
        })
      ),
      NOW
    )

    expect(view.providers.map(p => [p.slug, p.current])).toEqual([
      ['anthropic', true],
      ['openrouter', false]
    ])
    expect(view.providers[1].limitedUntilMs).toBe(NOW + HOUR)
    expect(view.limitedCount).toBe(1)
  })
})

describe('other apps on this Mac', () => {
  const antigravity = (claudeUsed: number): UsageSourceResult => ({
    fetchedAt: NOW,
    groups: [
      {
        name: 'Gemini Models',
        windows: [{ id: 'gemini-weekly', label: 'Weekly', resetsAt: iso(2 * DAY), usedPercent: 22 }]
      },
      {
        name: 'Claude and GPT models',
        windows: [
          { id: '3p-weekly', label: 'Weekly', resetsAt: iso(HOUR), usedPercent: claudeUsed },
          { id: '3p-5h', label: '5-hour', resetsAt: null, usedPercent: 0 }
        ]
      }
    ],
    id: 'antigravity',
    message: null,
    name: 'Antigravity',
    status: 'ok'
  })

  it('draws an app after Hermes’s providers, one block per model group', () => {
    const view = buildUsageLimitsView(
      options(row({ slug: 'openai-codex', usage: { windows: [{ label: 'Weekly', used_percent: 5 }] } })),
      NOW,
      [antigravity(61)]
    )

    expect(view.providers.map(p => [p.slug, p.origin])).toEqual([
      ['openai-codex', 'hermes'],
      ['app:antigravity', 'app']
    ])
    const app = view.providers[1]
    expect(app.accounts.map(a => [a.label, a.windows.map(w => [w.label, w.remaining])])).toEqual([
      ['Gemini Models', [['Weekly', 78]]],
      [
        'Claude and GPT models',
        [
          ['Weekly', 39],
          ['5-hour', 100]
        ]
      ]
    ])
    expect(view.headline?.provider.name).toBe('Antigravity')
    expect(view.headline?.account.label).toBe('Claude and GPT models')
  })

  it('counts an exhausted model group as limited until its window rolls over', () => {
    const view = buildUsageLimitsView(options(), NOW, [antigravity(100)])
    const claude = view.providers[0].accounts[1]

    expect(claude.state).toBe('limited')
    expect(claude.resetMs).toBe(NOW + HOUR)
    expect(view.limitedCount).toBe(1)
    expect(headlineTone(view)).toBe('danger')
  })

  it('names an installed app that could not report, with its reason, and draws nothing for it', () => {
    const view = buildUsageLimitsView(options(), NOW, [
      {
        fetchedAt: NOW,
        groups: [],
        id: 'grok-build',
        message: "`grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.",
        name: 'Grok Build',
        status: 'unavailable'
      }
    ])

    expect(view.providers).toEqual([])
    expect(view.appNotes).toEqual([
      {
        id: 'grok-build',
        message: "`grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.",
        name: 'Grok Build'
      }
    ])
    expect(view.headline).toBeNull()
  })
})

describe('headlineTone', () => {
  const single = (used: number) =>
    buildUsageLimitsView(
      options(row({ slug: 'openai-codex', usage: { windows: [{ label: 'Weekly', used_percent: used }] } })),
      NOW
    )

  it('stays quiet with room left, warns at the notice line, and goes red when a window is out', () => {
    expect(headlineTone(single(50))).toBeNull()
    expect(headlineTone(single(80))).toBe('warn')
    expect(headlineTone(single(100))).toBe('danger')
  })
})

describe('pace', () => {
  it('reads ahead, on and under pace against the time left in the window', () => {
    const base = { key: 'w', label: 'Weekly', resetMs: null, scope: 'account' as const }

    expect(paceOf({ ...base, remaining: 20, timeLeft: 60 })).toBe('ahead')
    expect(paceOf({ ...base, remaining: 58, timeLeft: 60 })).toBe('on')
    expect(paceOf({ ...base, remaining: 90, timeLeft: 60 })).toBe('under')
    expect(paceOf({ ...base, remaining: 90, timeLeft: null })).toBeNull()
  })

  it('tells window lengths from the labels providers send', () => {
    expect(windowLengthMs('Session')).toBe(5 * HOUR)
    expect(windowLengthMs('Current session')).toBe(5 * HOUR)
    expect(windowLengthMs('5-hour')).toBe(5 * HOUR)
    expect(windowLengthMs('Opus week')).toBe(7 * DAY)
    expect(windowLengthMs('Today')).toBe(DAY)
    expect(windowLengthMs('API key quota')).toBeNull()
  })
})

describe('formatResetsIn', () => {
  it('counts down in the coarsest useful units', () => {
    expect(formatResetsIn(NOW + 42 * MINUTE, NOW)).toBe('in 42m')
    expect(formatResetsIn(NOW + 3 * HOUR + 12 * MINUTE, NOW)).toBe('in 3h 12m')
    expect(formatResetsIn(NOW + 2 * DAY + 5 * HOUR, NOW)).toBe('in 2d 5h')
    expect(formatResetsIn(NOW - MINUTE, NOW)).toBeNull()
    expect(formatResetsIn(null, NOW)).toBeNull()
  })
})
