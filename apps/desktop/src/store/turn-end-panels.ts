import type { ReadableAtom } from 'nanostores'

import { Codecs, persistentAtom } from '@/lib/persisted'

/**
 * T3's "Open pull requests and changes panels proactively": when the FOCUSED chat's turn finishes,
 * open the review pane if the turn left changes in its folder, and the PR card if its PR moved.
 * Off by default. This window's preference only (global scope): it is about what this window shows.
 *
 * Background chats never open anything (DESIGN: no pane opening from background events), and
 * nothing here takes focus from the composer.
 */
export const $openPanelsOnTurnEnd = persistentAtom('hermes.desktop.openPanelsOnTurnEnd', false, Codecs.bool)

/** Dots that mean the chat's turn is still going or waits on the user (`hasLiveTurn`). */
const BUSY_DOTS = new Set(['background', 'delegating', 'needs-input', 'stalled', 'working'])

export interface TurnRepoFacts {
  changed: number
  /** Added + removed lines vs HEAD. */
  lines: number
}

export interface TurnPrFacts {
  number: number
  state: string
  draft: boolean
  checks: string
}

export interface TurnSnapshot {
  repo: null | TurnRepoFacts
  pr: null | TurnPrFacts
  /** `$workspaceChangeTick`: a file-mutating tool ran. */
  tick: number
}

/** Pure: which panels a finished turn earns. */
export function turnEndPanels(start: TurnSnapshot, end: TurnSnapshot): { prCard: boolean; review: boolean } {
  const repo = end.repo
  const before = start.repo

  const edited =
    end.tick !== start.tick ||
    !before ||
    (repo !== null && (repo.changed > before.changed || repo.lines !== before.lines))

  const pr = end.pr
  const was = start.pr

  const prMoved =
    pr !== null &&
    (!was || was.number !== pr.number || was.state !== pr.state || was.draft !== pr.draft || was.checks !== pr.checks)

  return { prCard: prMoved, review: Boolean(repo && repo.changed > 0 && edited) }
}

export interface TurnEndDeps {
  enabled: ReadableAtom<boolean>
  focusedSessionId: ReadableAtom<null | string>
  focusedCwd: ReadableAtom<null | string | undefined>
  dots: ReadableAtom<Record<string, string | undefined>>
  tick: ReadableAtom<number>
  repo: (cwd: string) => null | TurnRepoFacts
  pr: (cwd: string) => null | TurnPrFacts
  /** Re-read the folder's git and PR state; the end snapshot is taken after it settles. */
  refresh: (cwd: string) => Promise<unknown>
  openReview: (cwd: string) => void
  openPrCard: (cwd: string) => void
}

interface Turn {
  sessionId: string
  cwd: string
  start: TurnSnapshot
}

/** Watch the focused chat for busy → idle. Returns the unsubscribe. */
export function watchTurnEnd(deps: TurnEndDeps): () => void {
  let turn: null | Turn = null
  let lastFocus: null | string = null
  let generation = 0

  const invalidate = () => {
    generation += 1
    turn = null
  }

  const snapshot = (cwd: string): TurnSnapshot => ({ pr: deps.pr(cwd), repo: deps.repo(cwd), tick: deps.tick.get() })

  const stillFocused = (finished: Turn) =>
    deps.enabled.get() &&
    deps.focusedSessionId.get() === finished.sessionId &&
    deps.focusedCwd.get()?.trim() === finished.cwd &&
    !BUSY_DOTS.has(deps.dots.get()[finished.sessionId] ?? '')

  async function finish(finished: Turn): Promise<void> {
    if (!stillFocused(finished)) {
      return
    }
    const started = generation
    await deps.refresh(finished.cwd).catch(() => undefined)

    // The user may have moved to another chat, or a new turn started, while git was read.
    if (generation !== started || !stillFocused(finished)) {
      return
    }

    const panels = turnEndPanels(finished.start, snapshot(finished.cwd))

    if (panels.review) {
      deps.openReview(finished.cwd)
    }

    if (panels.prCard) {
      deps.openPrCard(finished.cwd)
    }
  }

  const check = () => {
    const sessionId = deps.focusedSessionId.get()
    const busy = Boolean(sessionId && BUSY_DOTS.has(deps.dots.get()[sessionId] ?? ''))

    if (sessionId !== lastFocus) {
      // A turn only counts for the chat it ran in while that chat stayed in front.
      lastFocus = sessionId
      invalidate()
    }

    if (!sessionId || !deps.enabled.get()) {
      turn = null

      return
    }

    if (busy && !turn) {
      const cwd = deps.focusedCwd.get()?.trim()
      turn = cwd ? { cwd, sessionId, start: snapshot(cwd) } : null
    } else if (!busy && turn) {
      const finished = turn
      turn = null
      void finish(finished)
    }
  }

  const unsubscribers = [deps.focusedSessionId, deps.dots, deps.enabled].map(store => store.listen(check))
  unsubscribers.push(deps.focusedCwd.listen(invalidate))
  check()

  return () => {
    invalidate()
    unsubscribers.forEach(stop => stop())
  }
}

let stopActive: (() => void) | null = null
let holders = 0

/** Ref-counted start: several headers may mount the hook, one watcher runs. */
export function holdTurnEndWatcher(start: () => () => void): () => void {
  holders += 1

  if (!stopActive) {
    stopActive = start()
  }

  return () => {
    holders -= 1

    if (holders <= 0) {
      holders = 0
      stopActive?.()
      stopActive = null
    }
  }
}
