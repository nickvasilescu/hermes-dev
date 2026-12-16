import { atom } from 'nanostores'
import { describe, expect, it, vi } from 'vitest'

import {
  $openPanelsOnTurnEnd,
  turnEndPanels,
  type TurnPrFacts,
  type TurnRepoFacts,
  watchTurnEnd
} from './turn-end-panels'

const CWD = '/Users/me/code/acme-web'

function harness(start: { repo?: null | TurnRepoFacts; pr?: null | TurnPrFacts } = {}) {
  const enabled = atom(true)
  const focusedSessionId = atom<null | string>('a')
  const focusedCwd = atom<null | string>(CWD)
  const dots = atom<Record<string, string | undefined>>({})
  const tick = atom(0)
  let repo: null | TurnRepoFacts = start.repo === undefined ? { changed: 0, lines: 0 } : start.repo
  let pr: null | TurnPrFacts = start.pr ?? null
  const openReview = vi.fn()
  const openPrCard = vi.fn()
  const refresh = vi.fn().mockResolvedValue(undefined)

  const stop = watchTurnEnd({
    dots,
    enabled,
    focusedCwd,
    focusedSessionId,
    openPrCard,
    openReview,
    pr: () => pr,
    refresh,
    repo: () => repo,
    tick
  })

  return {
    dots,
    enabled,
    focusedCwd,
    focusedSessionId,
    openPrCard,
    openReview,
    refresh,
    setPr: (next: null | TurnPrFacts) => (pr = next),
    setRepo: (next: null | TurnRepoFacts) => (repo = next),
    stop,
    tick
  }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0))

describe('open panels when a turn finishes', () => {
  it('is off by default', () => {
    expect($openPanelsOnTurnEnd.get()).toBe(false)
  })

  it('opens the review pane when the focused chat goes busy → idle having edited files', async () => {
    const h = harness()

    h.dots.set({ a: 'working' })
    h.setRepo({ changed: 2, lines: 14 })
    h.tick.set(1)
    h.dots.set({ a: 'idle' })
    await settle()

    expect(h.refresh).toHaveBeenCalledWith(CWD)
    expect(h.openReview).toHaveBeenCalledWith(CWD)
    expect(h.openPrCard).not.toHaveBeenCalled()
  })

  it('opens the PR card when the PR state or checks moved during the turn', async () => {
    const h = harness({ pr: { checks: 'pending', draft: false, number: 12, state: 'open' } })

    h.dots.set({ a: 'working' })
    h.setPr({ checks: 'success', draft: false, number: 12, state: 'open' })
    h.dots.set({ a: 'unread' })
    await settle()

    expect(h.openPrCard).toHaveBeenCalledWith(CWD)
    expect(h.openReview).not.toHaveBeenCalled()
  })

  it('does nothing for a turn that changed nothing', async () => {
    const h = harness({
      pr: { checks: 'success', draft: false, number: 12, state: 'open' },
      repo: { changed: 3, lines: 9 }
    })

    h.dots.set({ a: 'working' })
    h.dots.set({ a: 'idle' })
    await settle()

    expect(h.openReview).not.toHaveBeenCalled()
    expect(h.openPrCard).not.toHaveBeenCalled()
  })

  it('never acts for a background chat', async () => {
    const h = harness()

    h.dots.set({ b: 'working' })
    h.setRepo({ changed: 2, lines: 14 })
    h.tick.set(1)
    h.dots.set({ b: 'idle' })
    await settle()

    expect(h.refresh).not.toHaveBeenCalled()
    expect(h.openReview).not.toHaveBeenCalled()
  })

  it('drops the turn when the user switches chats, before or while git is read', async () => {
    const h = harness()

    h.dots.set({ a: 'working' })
    h.focusedSessionId.set('b')
    h.setRepo({ changed: 2, lines: 14 })
    h.dots.set({ a: 'idle' })
    await settle()
    expect(h.refresh).not.toHaveBeenCalled()

    h.focusedSessionId.set('a')
    h.dots.set({ a: 'working' })
    h.tick.set(2)
    h.dots.set({ a: 'idle' })
    h.focusedSessionId.set('b')
    await settle()

    expect(h.openReview).not.toHaveBeenCalled()
  })

  it('stops the host probe and pending auto-open when Local review loses its checkout', async () => {
    const h = harness()
    h.dots.set({ a: 'working' })
    h.focusedCwd.set(null)
    h.dots.set({ a: 'idle' })
    await settle()
    expect.soft(h.refresh).not.toHaveBeenCalled()

    h.focusedCwd.set(CWD)
    h.dots.set({ a: 'working' })
    h.setRepo({ changed: 2, lines: 14 })
    h.dots.set({ a: 'idle' })
    h.stop()
    await settle()
    expect(h.openReview).not.toHaveBeenCalled()
  })

  it('does not resurrect a pending open after the same Local checkout is restored', async () => {
    const h = harness()
    h.dots.set({ a: 'working' })
    h.setRepo({ changed: 2, lines: 14 })
    h.dots.set({ a: 'idle' })
    h.focusedCwd.set(null)
    h.focusedCwd.set(CWD)
    await settle()
    expect(h.openReview).not.toHaveBeenCalled()
  })

  it('only counts busy → idle: waiting on the user is not the end of a turn', async () => {
    const h = harness()

    h.setRepo({ changed: 2, lines: 14 })
    h.tick.set(1)
    h.dots.set({ a: 'idle' })
    h.dots.set({ a: 'working' })
    h.dots.set({ a: 'needs-input' })
    await settle()

    expect(h.refresh).not.toHaveBeenCalled()
    expect(h.openReview).not.toHaveBeenCalled()
  })

  it('does nothing while the preference is off', async () => {
    const h = harness()
    h.enabled.set(false)

    h.dots.set({ a: 'working' })
    h.setRepo({ changed: 2, lines: 14 })
    h.dots.set({ a: 'idle' })
    await settle()

    expect(h.refresh).not.toHaveBeenCalled()
    expect(h.openReview).not.toHaveBeenCalled()
  })

  it('judges a turn by what it changed', () => {
    const clean = { pr: null, repo: { changed: 0, lines: 0 }, tick: 0 }

    expect(turnEndPanels(clean, { ...clean, repo: { changed: 1, lines: 4 } }).review).toBe(true)
    expect(
      turnEndPanels({ ...clean, repo: { changed: 1, lines: 4 } }, { ...clean, repo: { changed: 1, lines: 9 } }).review
    ).toBe(true)
    expect(
      turnEndPanels({ ...clean, repo: { changed: 1, lines: 4 } }, { ...clean, repo: { changed: 0, lines: 0 }, tick: 1 })
        .review
    ).toBe(false)
    expect(
      turnEndPanels(clean, { ...clean, pr: { checks: 'none', draft: false, number: 3, state: 'open' } }).prCard
    ).toBe(true)
  })
})
