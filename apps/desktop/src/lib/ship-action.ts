import type { HermesShipPr, HermesShipStatus } from '@/global'
import { SHIP_COPY as C } from '@/lib/ship-copy'

// The ship control's next step (after T3's resolveQuickAction): one primary action picked from the
// checkout's state, so the header button always reads as the obvious thing to do next — Commit,
// push & PR → Push & create PR → Pull → Merge → Clean up — or a disabled hint saying why not.

export type ShipStep = 'commit' | 'pr' | 'push'

export type ShipQuickAction =
  | { kind: 'cleanup' | 'fixChecks' | 'merge' | 'publish' | 'pull' | 'update'; label: string; hint?: string }
  | { kind: 'hint'; label: string; hint: string }
  | { kind: 'run'; label: string; steps: ShipStep[] }
  | { kind: 'viewPr'; label: string; hint?: string }

/** Visual emphasis of the header ship split button (after T3/bb semantic hierarchy):
 *  - `destructive`: conflicts or failing checks (red tint)
 *  - `warning`: changes requested by a reviewer (amber tint)
 *  - `ready`: PR is green & ready to merge (green tint)
 *  - `action`: clear next git step (commit / push / PR / pull / update / cleanup)
 *  - `quiet`: nothing to do or waiting passively (up to date / pending checks / draft / auto-merge) */
export type ShipActionTone = 'action' | 'destructive' | 'quiet' | 'ready' | 'warning'

export function shipActionTone(action: ShipQuickAction, status?: HermesShipStatus | null): ShipActionTone {
  switch (action.kind) {
    case 'fixChecks':
      return 'destructive'
    case 'update':
      return status?.pr?.state === 'open' && status.pr.mergeable === 'conflicting' ? 'destructive' : 'action'
    case 'merge':
      return 'ready'
    case 'viewPr':
      return status?.pr?.reviewDecision === 'changes_requested' ? 'warning' : 'quiet'
    case 'hint':
      return 'quiet'
    case 'cleanup':
    case 'publish':
    case 'pull':
    case 'run':
      return 'action'
  }
}

const RUN_LABELS: Record<string, string> = {
  commit: C.commit,
  'commit,push': C.commitPush,
  'commit,push,pr': C.commitPushPr,
  pr: C.createPr,
  push: C.push,
  'push,pr': C.pushPr
}

const run = (...steps: ShipStep[]): ShipQuickAction => ({ kind: 'run', label: RUN_LABELS[steps.join(',')], steps })

const hint = (label: string, text: string): ShipQuickAction => ({ hint: text, kind: 'hint', label })

/** What GitHub itself refuses (draft, conflicts); checks and reviews only warn. */
export function mergeHardBlocker(pr: HermesShipPr): null | string {
  if (pr.draft) {
    return C.hintDraft
  }

  return pr.mergeable === 'conflicting' ? C.hintConflicts : null
}

/** Why an open PR isn't ready to merge yet, or null when it is. */
export function mergeBlocker(pr: HermesShipPr): null | string {
  const hard = mergeHardBlocker(pr)

  if (hard) {
    return hard
  }

  if (pr.checks.state === 'failure') {
    return C.hintChecksFailing
  }

  if (pr.checks.state === 'pending') {
    return C.hintChecksPending
  }

  return pr.reviewDecision === 'changes_requested' ? C.hintChangesRequested : null
}

const isDefaultBranch = (s: HermesShipStatus) => Boolean(s.branch && s.branch === s.defaultBranch)

const prOpen = (s: HermesShipStatus) => s.pr?.state === 'open'

/** With uncommitted changes: commit, then go as far as the branch allows. */
function withChanges(s: HermesShipStatus): ShipQuickAction {
  if (s.behind > 0 || !s.hasOrigin) {
    return run('commit')
  }

  return prOpen(s) || isDefaultBranch(s) || !s.ghReady ? run('commit', 'push') : run('commit', 'push', 'pr')
}

function withoutUpstream(s: HermesShipStatus): ShipQuickAction {
  if (isDefaultBranch(s)) {
    return run('push')
  }

  if (s.aheadOfDefault === 0) {
    return hint(C.push, C.hintNothingToPush)
  }

  return s.ghReady ? run('push', 'pr') : run('push')
}

/** What an open PR needs next (after T3's resolveThreadPanelPullRequestAction): conflicts first, since
 *  GitHub runs no checks on a conflicting PR; then a failing CI; then the merge. */
function withPr(pr: HermesShipPr): ShipQuickAction {
  if (pr.mergeable === 'conflicting') {
    return { hint: C.hintConflictsUpdate(pr.baseBranch), kind: 'update', label: C.updateBranch }
  }

  if (pr.autoMerge) {
    return { hint: C.hintAutoMerge, kind: 'viewPr', label: C.viewPr(pr.number) }
  }

  if (!pr.draft && pr.checks.state === 'failure') {
    return { hint: C.hintFixChecks, kind: 'fixChecks', label: C.fixChecks }
  }

  const blocker = mergeBlocker(pr)

  return blocker
    ? { hint: blocker, kind: 'viewPr', label: C.viewPr(pr.number) }
    : { kind: 'merge', label: C.merge(pr.number) }
}

function syncedBranch(s: HermesShipStatus): ShipQuickAction {
  if (s.ahead > 0 && s.behind > 0) {
    return hint(C.syncBranch, C.hintDiverged)
  }

  if (s.behind > 0) {
    return { kind: 'pull', label: C.pull }
  }

  if (s.ahead > 0) {
    return prOpen(s) || isDefaultBranch(s) || !s.ghReady ? run('push') : run('push', 'pr')
  }

  if (s.pr && prOpen(s)) {
    return withPr(s.pr)
  }

  return !isDefaultBranch(s) && s.aheadOfDefault > 0 && s.ghReady ? run('pr') : hint(C.upToDate, C.hintUpToDate)
}

export function resolveShipAction(s: HermesShipStatus | null | undefined, busy = false): ShipQuickAction {
  if (busy) {
    return hint(C.commit, C.hintBusy)
  }

  if (!s) {
    return hint(C.commit, C.hintUnavailable)
  }

  if (!s.branch) {
    return hint(C.commit, C.hintDetached)
  }

  if (s.changed > 0) {
    return withChanges(s)
  }

  if (s.pr?.state === 'merged') {
    return { hint: C.hintMerged(s.pr.number), kind: 'cleanup', label: C.cleanUp }
  }

  if (!s.hasOrigin) {
    return s.ghReady ? { kind: 'publish', label: C.publish } : hint(C.push, C.hintNoOrigin)
  }

  return s.upstream ? syncedBranch(s) : withoutUpstream(s)
}

/** Pushing straight to the default branch skips review: ask first (T3's default-branch guard). */
export function needsDefaultBranchConfirm(s: HermesShipStatus | null | undefined, steps: readonly ShipStep[]): boolean {
  return Boolean(s && isDefaultBranch(s) && steps.some(step => step === 'push' || step === 'pr'))
}

export type ShipMenuId =
  | 'cancelAutoMerge'
  | 'cleanup'
  | 'commit'
  | 'createPr'
  | 'fixChecks'
  | 'merge'
  | 'newBranch'
  | 'prDetails'
  | 'publish'
  | 'pull'
  | 'push'
  | 'ready'
  | 'resolve'
  | 'review'
  | 'update'
  | 'viewPr'

export interface ShipMenuItem {
  id: ShipMenuId
  label: string
  /** Why the item can't run, shown as its tooltip; absent = enabled. */
  disabled?: string
}

function pushBlocker(s: HermesShipStatus): string | undefined {
  if (!s.hasOrigin) {
    return C.hintNoOrigin
  }

  return s.upstream && s.ahead === 0 ? C.hintNothingToPush : undefined
}

function prItems(s: HermesShipStatus): ShipMenuItem[] {
  const pr = s.pr

  if (!pr) {
    const blocked = !s.ghReady ? C.hintNoGh : isDefaultBranch(s) || !s.hasOrigin ? C.hintNothingToPush : undefined

    return [{ disabled: blocked, id: 'createPr', label: C.menuCreatePr }]
  }

  const items: ShipMenuItem[] = [
    { id: 'prDetails', label: C.menuPrDetails },
    { id: 'viewPr', label: C.menuViewPr }
  ]

  if (pr.state === 'open') {
    items.push({ disabled: mergeHardBlocker(pr) ?? undefined, id: 'merge', label: C.menuMerge })
  }

  if (pr.state === 'open' && pr.draft) {
    items.push({ id: 'ready', label: C.menuReady })
  }

  return [...items, ...prRepairItems(pr)]
}

/** Hand-offs to the agent and auto-merge, listed only while they apply. */
function prRepairItems(pr: HermesShipPr): ShipMenuItem[] {
  if (pr.state !== 'open') {
    return []
  }

  const items: ShipMenuItem[] = []

  if (pr.mergeable === 'conflicting') {
    items.push({ id: 'resolve', label: C.menuResolve })
  }

  if (pr.checks.state === 'failure') {
    items.push({ id: 'fixChecks', label: C.menuFixChecks })
  }

  if (pr.autoMerge) {
    items.push({ id: 'cancelAutoMerge', label: C.menuCancelAutoMerge })
  }

  return items
}

/** The branch an update rebases onto: the PR's base, else the default branch. */
export const updateBase = (s: HermesShipStatus) => s.pr?.baseBranch || s.defaultBranch || ''

/** Why "Update branch" can't run, or undefined when it can. */
export function updateBlocker(s: HermesShipStatus): string | undefined {
  if (!s.branch || isDefaultBranch(s) || !updateBase(s)) {
    return C.hintOnBase
  }

  if (s.changed > 0) {
    return C.hintCommitFirst
  }

  const conflicting = s.pr?.state === 'open' && s.pr.mergeable === 'conflicting'

  return s.behindBase > 0 || conflicting ? undefined : C.hintBaseUpToDate(updateBase(s))
}

/** Every git action, always listed (T3 keeps the menu stable), each disabled with its reason. */
export function shipMenuItems(s: HermesShipStatus | null | undefined): ShipMenuItem[] {
  if (!s?.branch) {
    return [{ id: 'review', label: C.menuReview }]
  }

  const items: ShipMenuItem[] = [
    { disabled: s.changed > 0 ? undefined : C.hintNoChanges, id: 'commit', label: C.menuCommit },
    { disabled: pushBlocker(s), id: 'push', label: C.menuPush },
    { disabled: s.upstream && s.behind > 0 ? undefined : C.hintNothingToPull, id: 'pull', label: C.menuPull },
    { disabled: updateBlocker(s), id: 'update', label: C.menuUpdate(updateBase(s) || C.updateBranch) },
    ...prItems(s),
    { id: 'newBranch', label: C.menuNewBranch }
  ]

  if (!s.hasOrigin) {
    items.push({ disabled: s.ghReady ? undefined : C.hintNoGh, id: 'publish', label: C.menuPublish })
  }

  if (s.pr?.state === 'merged') {
    items.push({ id: 'cleanup', label: C.menuCleanUp })
  }

  items.push({ id: 'review', label: C.menuReview })

  return items
}
