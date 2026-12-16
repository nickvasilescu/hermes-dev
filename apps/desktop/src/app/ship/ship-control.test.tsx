// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RootTooltipProvider } from '@/components/ui/tooltip'
import type { HermesShipStatus } from '@/global'
import { _resetShipForTests, nudgeShipPrCard, setShipBusy } from '@/store/ship'

import { ShipControl } from './ship-control'

vi.mock('@/lib/oneshot', () => ({
  requestOneShot: vi.fn(async (req: { template?: string }) =>
    req.template === 'commit_message' ? 'feat: add the thing' : 'Add the thing\n\n## Changes\n- the thing'
  )
}))

const status = (over: Partial<HermesShipStatus> = {}): HermesShipStatus => ({
  ahead: 0,
  aheadOfDefault: 0,
  behind: 0,
  behindBase: 0,
  branch: 'feat/x',
  changed: 2,
  defaultBranch: 'main',
  ghReady: true,
  hasOrigin: true,
  pr: null,
  upstream: null,
  ...over
})

const ship = {
  createBranch: vi.fn(async (_cwd: string, branch: string) => ({ branch })),
  createPr: vi.fn(async () => ({ number: 7, url: 'https://github.com/o/r/pull/7' })),
  markReady: vi.fn(),
  mergePr: vi.fn(),
  prContext: vi.fn(async () => ({ commits: 'feat: add the thing', diff: '+thing' })),
  publish: vi.fn(),
  pull: vi.fn(async () => ({ ok: true })),
  status: vi.fn(async () => status())
}

const review = {
  commit: vi.fn(async () => ({ ok: true })),
  commitContext: vi.fn(async () => ({ diff: '+thing', recent: '' })),
  push: vi.fn(async () => ({ ok: true }))
}

const original = window.hermesDesktop

beforeEach(() => {
  _resetShipForTests()
  Object.values({ ...ship, ...review }).forEach(fn => fn.mockClear())
  window.hermesDesktop = {
    ...original,
    git: { repoStatus: vi.fn(async () => null), review, ship },
    openExternal: vi.fn()
  } as never
})

afterEach(() => {
  cleanup()
  window.hermesDesktop = original
})

const mount = () =>
  render(
    <RootTooltipProvider>
      <ShipControl cwd="/repo" sessionId={null} />
    </RootTooltipProvider>
  )

describe('ShipControl', () => {
  it('stays hidden off-repo', async () => {
    ship.status.mockResolvedValueOnce(null as never)
    const { container } = mount()

    await waitFor(() => expect(ship.status).toHaveBeenCalled())
    expect(container.querySelector('[data-slot="ship-control"]')).toBeNull()
  })

  it('one click on a dirty feature branch commits with a drafted message, pushes and opens a PR', async () => {
    mount()

    const primary = await screen.findByRole('button', { name: 'Commit, push & PR' })

    await act(async () => {
      fireEvent.click(primary)
    })

    await waitFor(() => expect(ship.createPr).toHaveBeenCalled())
    expect(review.commit).toHaveBeenCalledWith('/repo', 'feat: add the thing', false)
    expect(ship.createPr).toHaveBeenCalledWith('/repo', {
      body: '## Changes\n- the thing',
      draft: undefined,
      title: 'Add the thing'
    })
  })

  it('asks before pushing to the default branch, and can branch off instead', async () => {
    ship.status.mockResolvedValue(status({ branch: 'main', upstream: 'origin/main' }))
    mount()

    const primary = await screen.findByRole('button', { name: 'Commit & push' })

    fireEvent.click(primary)

    expect(await screen.findByText('Push to main?')).toBeTruthy()
    expect(review.commit).not.toHaveBeenCalled()

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Create branch & continue' }))
    })

    await waitFor(() => expect(ship.createPr).toHaveBeenCalled())
    expect(ship.createBranch).toHaveBeenCalledWith('/repo', expect.stringMatching(/^hermes\//))
    expect(review.commit).toHaveBeenCalled()
    ship.status.mockImplementation(async () => status())
  })

  it('pulls when the branch is behind', async () => {
    ship.status.mockResolvedValue(status({ behind: 2, changed: 0, upstream: 'origin/feat/x' }))
    mount()

    await act(async () => {
      fireEvent.click(await screen.findByRole('button', { name: 'Pull' }))
    })

    await waitFor(() => expect(ship.pull).toHaveBeenCalledWith('/repo'))
    ship.status.mockImplementation(async () => status())
  })

  it('opens the PR card when a finished turn asks for this folder, leaving focus in the composer', async () => {
    ship.status.mockResolvedValue(
      status({
        changed: 0,
        pr: {
          additions: 3,
          autoMerge: false,
          baseBranch: 'main',
          changedFiles: 1,
          checks: { failed: 0, items: [], passed: 1, pending: 0, state: 'success' },
          deletions: 1,
          draft: false,
          headBranch: 'feat/x',
          mergeable: 'mergeable',
          number: 12,
          reviewDecision: 'none',
          state: 'open',
          title: 'Add the thing',
          url: 'https://github.com/me/acme-web/pull/12'
        },
        upstream: 'origin/feat/x'
      })
    )
    const composer = window.document.createElement('textarea')
    window.document.body.append(composer)
    composer.focus()
    mount()
    await screen.findByRole('button', { name: /Merge PR #12/ })

    act(() => nudgeShipPrCard('/elsewhere'))
    expect(window.document.querySelector('[data-slot="ship-pr-card"]')).toBeNull()

    act(() => nudgeShipPrCard('/repo'))

    await waitFor(() => expect(window.document.querySelector('[data-slot="ship-pr-card"]')).not.toBeNull())
    expect(window.document.activeElement).toBe(composer)
    composer.remove()
    ship.status.mockImplementation(async () => status())
  })

  it('applies semantic color tones and holds inline green success after shipping', async () => {
    const { container } = mount()

    await screen.findByRole('button', { name: 'Commit, push & PR' })
    expect(container.querySelector('.ship-split')?.getAttribute('data-tone')).toBe('action')

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Commit, push & PR' }))
    })

    await waitFor(() => expect(container.querySelector('.ship-split')?.hasAttribute('data-success')).toBe(true))
    expect(container.querySelector('.ship-split')?.getAttribute('data-tone')).toBe('ready')
    expect(container.querySelector('.ship-split')?.textContent).toContain('PR #7 opened')
  })

  it('shows destructive tone for failing checks and elapsed seconds while busy', async () => {
    ship.status.mockResolvedValue(
      status({
        changed: 0,
        pr: {
          additions: 1,
          autoMerge: false,
          baseBranch: 'main',
          changedFiles: 1,
          checks: { failed: 1, items: [], passed: 0, pending: 0, state: 'failure' },
          deletions: 0,
          draft: false,
          headBranch: 'feat/x',
          mergeable: 'mergeable',
          number: 9,
          reviewDecision: 'none',
          state: 'open',
          title: 'Fix',
          url: 'https://github.com/o/r/pull/9'
        },
        upstream: 'origin/feat/x'
      })
    )

    const { container } = mount()
    await screen.findByRole('button', { name: /Checks are failing/ })
    expect(container.querySelector('.ship-split')?.getAttribute('data-tone')).toBe('destructive')

    act(() => setShipBusy('/repo', 'Pushing…'))
    expect(container.querySelector('.ship-split')?.textContent).toContain('Pushing…')
    ship.status.mockImplementation(async () => status())
  })
})
