// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RootTooltipProvider } from '@/components/ui/tooltip'
import type { HermesRepoStatus, HermesShipPr, HermesShipStatus } from '@/global'
import { $repoStatusByCwd } from '@/store/coding-status'
import * as reviewStore from '@/store/review'
import { _resetShipForTests } from '@/store/ship'
import { $showComposerShipBar } from '@/store/ship-composer-bar'
import { $shipStatusByCwd } from '@/store/ship-status-cache'

import { ComposerShipBar } from './composer-ship-bar'

vi.mock('@/lib/oneshot', () => ({
  requestOneShot: vi.fn(async () => 'feat: ship it')
}))

const pr = (over: Partial<HermesShipPr> = {}): HermesShipPr => ({
  additions: 12,
  autoMerge: false,
  baseBranch: 'main',
  changedFiles: 2,
  checks: { failed: 0, items: [], passed: 2, pending: 0, state: 'success' },
  deletions: 4,
  draft: false,
  headBranch: 'feat/x',
  mergeable: 'mergeable',
  number: 18,
  reviewDecision: 'none',
  state: 'open',
  title: 'Ship bar',
  url: 'https://github.com/o/r/pull/18',
  ...over
})

const shipStatus = (over: Partial<HermesShipStatus> = {}): HermesShipStatus => ({
  ahead: 0,
  aheadOfDefault: 0,
  behind: 0,
  behindBase: 0,
  branch: 'feat/x',
  changed: 0,
  defaultBranch: 'main',
  ghReady: true,
  hasOrigin: true,
  pr: null,
  upstream: 'origin/feat/x',
  ...over
})

const ship = {
  createBranch: vi.fn(),
  createPr: vi.fn(async () => ({ number: 18, url: 'https://github.com/o/r/pull/18' })),
  markReady: vi.fn(async () => ({ ok: true })),
  mergePr: vi.fn(async () => ({ autoMerge: false, branchDeleted: true })),
  prContext: vi.fn(async () => ({ commits: '', diff: '' })),
  publish: vi.fn(),
  pull: vi.fn(),
  status: vi.fn(async () => shipStatus()),
  updateBranch: vi.fn()
}

const review = {
  commit: vi.fn(async () => ({ ok: true })),
  commitContext: vi.fn(async () => ({ diff: '+x', recent: '' })),
  push: vi.fn(async () => ({ ok: true }))
}

const original = window.hermesDesktop

beforeEach(() => {
  _resetShipForTests()
  $repoStatusByCwd.set({})
  $showComposerShipBar.set(true)
  Object.values({ ...ship, ...review }).forEach(fn => fn.mockClear())
  window.hermesDesktop = {
    ...original,
    git: { repoStatus: vi.fn(async () => null), review, ship },
    openExternal: vi.fn()
  } as never
})

afterEach(() => {
  cleanup()
  $showComposerShipBar.set(false)
  window.hermesDesktop = original
})

const mount = (cwd = '/repo') =>
  render(
    <RootTooltipProvider>
      <ComposerShipBar cwd={cwd} sessionId={null} />
    </RootTooltipProvider>
  )

describe('ComposerShipBar', () => {
  it('keeps the originating tile when another composer has focus', () => {
    const reveal = vi.spyOn(reviewStore, 'revealReview').mockImplementation(() => {})
    $shipStatusByCwd.set({ '/repo': shipStatus({ changed: 1 }) })
    try {
      render(
        <RootTooltipProvider>
          <ComposerShipBar cwd="/repo" sessionId="other" tile />
        </RootTooltipProvider>
      )
      fireEvent.click(screen.getByText('1 file'))
      expect(reveal).toHaveBeenCalledWith('/repo', 'tile:other')
    } finally {
      reveal.mockRestore()
    }
  })

  it('stays hidden when clean and without an open or merged PR', () => {
    $shipStatusByCwd.set({ '/repo': shipStatus() })
    const { container } = mount()

    expect(container.querySelector('[data-slot="composer-ship-bar"]')).toBeNull()
  })

  it('shows file count, colored +/- diff tally and Commit, push & PR on dirty work', () => {
    $shipStatusByCwd.set({ '/repo': shipStatus({ changed: 3, upstream: null }) })
    $repoStatusByCwd.set({ '/repo': { added: 84, changed: 3, removed: 12 } as HermesRepoStatus })

    const { container } = mount()

    expect(container.querySelector('[data-slot="composer-ship-changes"]')?.textContent).toContain('3 files')
    expect(container.querySelector('.composer-ship-tally-add')?.textContent).toBe('+84')
    expect(container.querySelector('.composer-ship-tally-remove')?.textContent).toBe('−12')
    expect(container.querySelector('[data-slot="composer-ship-cta"]')?.textContent).toContain('Commit, push & PR')
  })

  it('shows green ready-to-merge hint and Merge CTA for a green open PR', () => {
    $shipStatusByCwd.set({ '/repo': shipStatus({ pr: pr() }) })

    const { container } = mount()
    const step = container.querySelector('.composer-ship-step')
    const cta = container.querySelector('[data-slot="composer-ship-cta"]')

    expect(container.querySelector('[data-slot="composer-ship-pr"]')?.textContent).toContain('#18')
    expect(step?.textContent).toBe('ready to merge')
    expect(step?.getAttribute('data-tone')).toBe('ready')
    expect(cta?.textContent).toContain('Merge PR #18')
    expect(cta?.getAttribute('data-tone')).toBe('ready')
  })

  it('shows red danger tone and Fix checks CTA when CI fails', () => {
    $shipStatusByCwd.set({
      '/repo': shipStatus({
        pr: pr({ checks: { failed: 2, items: [], passed: 1, pending: 0, state: 'failure' } })
      })
    })

    const { container } = mount()
    const step = container.querySelector('.composer-ship-step')
    const cta = container.querySelector('[data-slot="composer-ship-cta"]')

    expect(step?.textContent).toBe('2 failing')
    expect(step?.getAttribute('data-tone')).toBe('danger')
    expect(cta?.textContent).toContain('Fix checks')
    expect(cta?.getAttribute('data-tone')).toBe('destructive')
  })

  it('offers Mark ready directly on a draft PR and invokes ship.markReady', async () => {
    $shipStatusByCwd.set({ '/repo': shipStatus({ pr: pr({ draft: true }) }) })
    mount()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Mark ready for review' }))
    })

    await waitFor(() => expect(ship.markReady).toHaveBeenCalledWith('/repo', 18))
  })
})
