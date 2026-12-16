import type { HermesBranchPullRequest, HermesShipPr } from '@/global'

/**
 * The next step a card's PR waits on, in a few words (after T3's PR status in the thread list). The
 * PR store answers state, draft and CI for every card; review and mergeability exist only in the ship
 * status the chat header already read for that folder, so those hints show only once it has.
 */
export type InboxPrHintId =
  | 'behindBase'
  | 'changesRequested'
  | 'checksFailing'
  | 'checksPassed'
  | 'checksPending'
  | 'closed'
  | 'conflicts'
  | 'draft'
  | 'merged'
  | 'open'
  | 'readyToMerge'

/** bb-inspired semantic hierarchy:
 *  - `danger` (red): conflicts or failing checks
 *  - `warning` (amber): reviewer requested changes or branch behind base
 *  - `ready` (green): ready to merge
 *  - `running` (animated shimmer): CI checks in flight
 *  - `quiet` (muted): passive info (draft, open, passed, merged, closed) */
export type InboxPrHintTone = 'danger' | 'quiet' | 'ready' | 'running' | 'warning'

export interface InboxPrHint {
  id: InboxPrHintId
  label: string
  tone: InboxPrHintTone
}

const makeHint = (id: InboxPrHintId, label: string, tone: InboxPrHintTone): InboxPrHint => ({ id, label, tone })

/** The header's richer read of the same PR, when it is the same PR. */
export function matchingShipPr(
  pr: HermesBranchPullRequest,
  shipPr: HermesShipPr | null | undefined
): HermesShipPr | undefined {
  return shipPr && shipPr.number === pr.number ? shipPr : undefined
}

function openPrHint(
  checks: string | undefined,
  ship: HermesShipPr | undefined,
  behindBase = 0
): InboxPrHint {
  if (ship?.mergeable === 'conflicting') {
    return makeHint('conflicts', 'conflicts', 'danger')
  }

  if (checks === 'failure') {
    const failed = ship?.checks.failed ?? 0

    return makeHint('checksFailing', failed > 0 ? `${failed} failing` : 'checks failing', 'danger')
  }

  if (ship?.reviewDecision === 'changes_requested') {
    return makeHint('changesRequested', 'changes requested', 'warning')
  }

  if (checks === 'pending') {
    const pending = ship?.checks.pending ?? 0

    return makeHint('checksPending', pending > 0 ? `${pending} running` : 'checks running', 'running')
  }

  if (ship && behindBase > 0) {
    return makeHint('behindBase', `behind ${ship.baseBranch}`, 'warning')
  }

  if (ship?.mergeable === 'mergeable' && ship.reviewDecision !== 'review_required') {
    return makeHint('readyToMerge', 'ready to merge', 'ready')
  }

  return checks === 'success' ? makeHint('checksPassed', 'checks passed', 'quiet') : makeHint('open', 'open', 'quiet')
}

/** Pure: what a card says about its PR. Failing work outranks waiting work, which outranks done. */
export function inboxPrHint(
  pr: HermesBranchPullRequest,
  shipPr?: HermesShipPr | null,
  behindBase = 0
): InboxPrHint {
  if (pr.state === 'merged' || pr.state === 'closed') {
    return makeHint(pr.state, pr.state, 'quiet')
  }

  if (pr.draft) {
    return makeHint('draft', 'draft', 'quiet')
  }

  const ship = matchingShipPr(pr, shipPr)

  return openPrHint(ship?.checks.state ?? pr.checks, ship, ship ? behindBase : 0)
}

export interface UncommittedTally {
  added: number
  changed: number
  removed: number
}

/** Uncommitted work in the chat's folder (with +/- line counts when cached), never a fetch. */
export function uncommittedTally(
  cwd: null | string | undefined,
  repoByCwd: Record<string, { added?: number; changed: number; removed?: number } | null>,
  shipByCwd: Record<string, { changed: number } | null>
): null | UncommittedTally {
  const folder = cwd?.trim()

  if (!folder) {
    return null
  }

  const repo = repoByCwd[folder]
  const changed = repo?.changed ?? shipByCwd[folder]?.changed ?? 0

  if (changed <= 0) {
    return null
  }

  return { added: repo?.added ?? 0, changed, removed: repo?.removed ?? 0 }
}

/** Uncommitted work in the chat's folder, from whatever git read is already cached; never a fetch. */
export function hasUncommittedChanges(
  cwd: null | string | undefined,
  repoByCwd: Record<string, { changed: number } | null>,
  shipByCwd: Record<string, { changed: number } | null>
): boolean {
  return uncommittedTally(cwd, repoByCwd, shipByCwd) !== null
}
