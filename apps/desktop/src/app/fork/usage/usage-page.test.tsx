// @vitest-environment jsdom
import type { ModelOptionsResult } from '@hermes/shared'
import { cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RootTooltipProvider } from '@/components/ui/tooltip'
import { queryClient } from '@/lib/query-client'
import { HOUR } from '@/lib/time'

const requestModelOptions = vi.hoisted(() => vi.fn<() => Promise<ModelOptionsResult>>())

vi.mock('@/lib/model-options', () => ({ requestModelOptions }))

import { UsagePage } from './usage-page'
import { UsageRailRow } from './usage-rail-row'

const soon = (hours: number) => new Date(Date.now() + hours * HOUR).toISOString()

function catalog(sessionUsed: number): ModelOptionsResult {
  return {
    providers: [
      {
        authenticated: true,
        name: 'ChatGPT or Codex Subscription',
        slug: 'openai-codex',
        usage: {
          windows: [
            { label: 'Session', used_percent: sessionUsed, resets_at: soon(2), scope: 'account' },
            { label: 'Weekly', used_percent: 5, resets_at: soon(72), scope: 'account' }
          ]
        }
      },
      { authenticated: true, name: 'Nous Portal', slug: 'nous' }
    ]
  }
}

function Where() {
  return <span data-testid="where">{useLocation().pathname}</span>
}

function renderAt(route: string, node: React.ReactNode) {
  return render(
    <RootTooltipProvider>
      <MemoryRouter initialEntries={[route]}>
        <Routes>
          <Route element={node} path="*" />
        </Routes>
        <Where />
      </MemoryRouter>
    </RootTooltipProvider>
  )
}

beforeEach(() => {
  queryClient.clear()
  requestModelOptions.mockReset()
})

afterEach(() => {
  cleanup()
  queryClient.clear()
})

describe('UsageRailRow', () => {
  it('opens the Usage page from the rail foot', async () => {
    requestModelOptions.mockResolvedValue(catalog(30))
    renderAt('/', <UsageRailRow />)

    const row = screen.getByRole('button', { name: 'Usage' })
    row.click()

    await waitFor(() => expect(screen.getByTestId('where').textContent).toBe('/usage'))
    await waitFor(() => expect(row.getAttribute('aria-current')).toBe('page'))
  })

  it('stays quiet with room left and warns with the share left once a plan runs low', async () => {
    requestModelOptions.mockResolvedValue(catalog(30))
    const { unmount } = renderAt('/', <UsageRailRow />)
    const quiet = screen.getByRole('button', { name: 'Usage' })

    await waitFor(() => expect(quiet.getAttribute('aria-description')).toContain('Session: 70% left'))
    expect(quiet.getAttribute('data-tone')).toBeNull()
    expect(quiet.querySelector('[data-slot="rail-alert"]')).toBeNull()
    unmount()
    queryClient.clear()

    requestModelOptions.mockResolvedValue(catalog(92))
    renderAt('/', <UsageRailRow />)
    const low = screen.getByRole('button', { name: 'Usage' })

    await waitFor(() => expect(low.getAttribute('data-tone')).toBe('warn'))
    expect(low.querySelector('[data-slot="rail-alert"]')).not.toBeNull()
    expect(within(low).getByText('8%')).toBeTruthy()
  })
})

describe('UsagePage', () => {
  it('shows each window’s share left and names the providers that report no limits', async () => {
    requestModelOptions.mockResolvedValue(catalog(30))
    const { container } = renderAt('/usage', <UsagePage />)

    await waitFor(() => expect(screen.getByText('ChatGPT or Codex Subscription')).toBeTruthy())
    const rows = container.querySelectorAll('[data-slot="usage-limit-row"]')

    expect([...rows].map(row => row.querySelector('.usage-limit-label')?.textContent)).toEqual(['Session', 'Weekly'])
    expect(screen.getByText('70% left')).toBeTruthy()
    expect(screen.getByText('95% left')).toBeTruthy()
    expect(screen.getByText('Nous Portal doesn’t report limits to Hermes.')).toBeTruthy()
  })

  it('lists other apps on this Mac under their own heading, and why one has no numbers', async () => {
    requestModelOptions.mockResolvedValue(catalog(30))
    const read = vi.fn(async () => [
      {
        fetchedAt: Date.now(),
        groups: [
          { name: 'Gemini Models', windows: [{ id: 'g-w', label: 'Weekly', resetsAt: soon(40), usedPercent: 22 }] },
          {
            name: 'Claude and GPT models',
            windows: [{ id: 'c-w', label: 'Weekly', resetsAt: soon(2), usedPercent: 61 }]
          }
        ],
        id: 'antigravity',
        message: null,
        name: 'Antigravity',
        status: 'ok' as const
      },
      {
        fetchedAt: Date.now(),
        groups: [],
        id: 'grok-build',
        message: '`grok usage` needs its background service. Run /usage inside grok instead.',
        name: 'Grok Build',
        status: 'unavailable' as const
      }
    ])
    const desktop = window as unknown as { hermesDesktop?: { usageSources?: { read: typeof read } } }
    const saved = desktop.hermesDesktop
    desktop.hermesDesktop = { ...saved, usageSources: { read } }

    try {
      const { container } = renderAt('/usage', <UsagePage />)

      await waitFor(() => expect(screen.getByText('Antigravity')).toBeTruthy())
      expect(screen.getByRole('heading', { name: 'Other apps on this Mac' })).toBeTruthy()
      expect(screen.getByText('Claude and GPT models')).toBeTruthy()
      expect(screen.getByText('39% left')).toBeTruthy()
      const note = container.querySelector('[data-slot="usage-app-note"]')
      expect(note?.textContent).toBe(
        'Grok Build: `grok usage` needs its background service. Run /usage inside grok instead.'.replace(/`/g, '')
      )
      expect(note?.querySelector('code')?.textContent).toBe('grok usage')
      expect(read).toHaveBeenCalledWith({ force: false })

      screen.getByRole('button', { name: 'Refresh' }).click()
      await waitFor(() => expect(read).toHaveBeenCalledWith({ force: true }))
    } finally {
      desktop.hermesDesktop = saved
    }
  })

  it('looks again shortly after opening so a cold usage cache fills in', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true })

    try {
      requestModelOptions.mockResolvedValue({ providers: [] })
      renderAt('/usage', <UsagePage />)

      await waitFor(() => expect(screen.getByText('No plan limits to show')).toBeTruthy())
      const before = requestModelOptions.mock.calls.length
      requestModelOptions.mockResolvedValue(catalog(30))
      await vi.advanceTimersByTimeAsync(7_000)

      await waitFor(() => expect(screen.getByText('70% left')).toBeTruthy())
      expect(requestModelOptions.mock.calls.length).toBeGreaterThan(before)
    } finally {
      vi.useRealTimers()
    }
  })
})
