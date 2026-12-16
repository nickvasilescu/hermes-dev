import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import type { HermesBranchPullRequest } from '@/global'
import { persistentAtom } from '@/lib/persisted'
import type { SessionInfo } from '@/types/hermes'

import { chatPrKey, refreshPullRequests } from './pull-requests'
import { offerTriageUndo, type SessionTriageRecord, sessionTriageState, settleSessions } from './session-triage'

/**
 * Settle a chat when its PR merges or closes (T3's automatic settlement, renderer side: it runs while
 * the app is open). Only chats still in the inbox move: one that is busy or waiting on the user
 * waits until it isn't, and one already settled or snoozed is left where the user put it.
 *
 * Each move is remembered as `<number>:<state>` per chat, so a chat the user brings back by hand
 * (or with Undo) is never settled again for the same PR state, while a reopened-then-merged PR
 * still settles it.
 */

/** Dots that mean the chat is busy or needs the user (`hasLiveTurn`). */
const BUSY_DOTS = new Set(['background', 'delegating', 'interrupted', 'needs-input', 'stalled', 'working'])

const TERMINAL_STATES = new Set(['closed', 'merged'])

/** One gh call per repo at most this often, however many chats share the repo. */
export const PR_WATCH_INTERVAL_MS = 150_000

const MEMO_CAP = 500

export const $prAutoSettled = persistentAtom<Record<string, string>>(
  'hermes.desktop.prAutoSettled',
  {},
  {
    decode: raw => {
      const parsed = JSON.parse(raw) as unknown

      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? Object.fromEntries(
            Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
          )
        : {}
    },
    encode: value => (Object.keys(value).length ? JSON.stringify(value) : null)
  }
)

export interface PrSettleFacts {
  rows: readonly SessionInfo[]
  prs: Record<string, HermesBranchPullRequest>
  stamps: Record<string, string>
  /** The chat's current branch when its worktree branch was renamed after it started. */
  branchOf: (row: SessionInfo) => string | undefined
  /** The repo root when the row doesn't carry one (its live worktree's main checkout). */
  rootOf?: (row: SessionInfo) => null | string | undefined
  dots: Record<string, string | undefined>
  triage: SessionTriageRecord
  /** The chat's profile rule: true settles, false never, undefined = config not read yet. */
  settles: (row: SessionInfo) => boolean | undefined
  memo: Record<string, string>
  now: number
}

export interface PrSettleMove {
  key: string
  pr: HermesBranchPullRequest
  row: SessionInfo
}

export interface PrSettlePlan {
  settle: PrSettleMove[]
  /** Chat key → PR signature, for every chat this pass decided on. */
  remember: Record<string, string>
}

const signature = (pr: HermesBranchPullRequest) => `${pr.number}:${pr.state}`

/** The PR a chat is tied to, if the PR store knows it. */
export function chatPullRequest(
  row: SessionInfo,
  facts: Pick<PrSettleFacts, 'branchOf' | 'prs' | 'rootOf' | 'stamps'>
): HermesBranchPullRequest | undefined {
  const key = chatPrKeyOf(row, facts)

  return key ? facts.prs[key] : undefined
}

function chatPrKeyOf(row: SessionInfo, facts: Pick<PrSettleFacts, 'branchOf' | 'rootOf' | 'stamps'>): null | string {
  if (row.cloud_workspace) {
    return null
  }

  const root = row.git_repo_root || facts.rootOf?.(row) || null

  return chatPrKey(row, facts.stamps, facts.branchOf(row) || row.git_branch, root)
}

/** Pure: which chats to settle now. */
export function planPrAutoSettle(facts: PrSettleFacts): PrSettlePlan {
  const plan: PrSettlePlan = { remember: {}, settle: [] }

  for (const row of facts.rows) {
    const pr = chatPullRequest(row, facts)

    if (!pr || !TERMINAL_STATES.has(pr.state) || row.archived) {
      continue
    }

    const key = sessionRowKey(row)
    const sig = signature(pr)
    const dot = facts.dots[row.id]

    if (facts.memo[key] === sig || BUSY_DOTS.has(dot ?? '')) {
      continue
    }

    if (sessionTriageState(facts.triage[key], { dot, lastUserMessageAt: row.last_user_message_at }, facts.now)) {
      // Already out of the inbox: the PR closing is not news to a chat the user filed away.
      plan.remember[key] = sig
      continue
    }

    if (facts.settles(row) === true) {
      plan.settle.push({ key, pr, row })
      plan.remember[key] = sig
    }
  }

  return plan
}

function rememberMoves(remember: Record<string, string>): void {
  if (!Object.keys(remember).length) {
    return
  }

  const merged = { ...$prAutoSettled.get(), ...remember }
  const keys = Object.keys(merged)

  $prAutoSettled.set(
    keys.length > MEMO_CAP ? Object.fromEntries(keys.slice(-MEMO_CAP).map(k => [k, merged[k]])) : merged
  )
}

export function prSettledMessage(pr: Pick<HermesBranchPullRequest, 'number' | 'state'>): string {
  return `Settled: PR #${pr.number} ${pr.state}.`
}

/** Settle what the plan says, with the shared triage Undo toast. Returns the chats it settled. */
export function applyPrAutoSettle(facts: PrSettleFacts): PrSettleMove[] {
  const plan = planPrAutoSettle(facts)

  rememberMoves(plan.remember)

  if (!plan.settle.length) {
    return []
  }

  const previous = settleSessions(
    plan.settle.map(move => move.key),
    facts.now
  )

  const only = plan.settle.length === 1 ? plan.settle[0].pr : null

  offerTriageUndo({
    kind: 'settled',
    message: count => (count === 1 && only ? prSettledMessage(only) : `Settled ${count} chats`),
    previous,
    undoLabel: 'Undo'
  })

  return plan.settle
}

/** The PR lookups worth asking GitHub about, grouped by repo: inbox chats whose PR could still move
 *  them (unknown, or open). Settled and snoozed chats, and chats whose rule is off, are skipped. */
export function prWatchLookups(facts: Omit<PrSettleFacts, 'memo'>): Record<string, string[]> {
  const byRepo = new Map<string, Set<string>>()

  for (const row of facts.rows) {
    const prKey = chatPrKeyOf(row, facts)
    const pr = prKey ? facts.prs[prKey] : undefined
    const triaged = sessionTriageState(
      facts.triage[sessionRowKey(row)],
      { dot: facts.dots[row.id], lastUserMessageAt: row.last_user_message_at },
      facts.now
    )

    if (!prKey || row.archived || triaged || facts.settles(row) === false || (pr && TERMINAL_STATES.has(pr.state))) {
      continue
    }

    const [root, lookup] = prKey.split('\n')

    if (root && lookup) {
      const lookups = byRepo.get(root)

      if (lookups) {
        lookups.add(lookup)
      } else {
        byRepo.set(root, new Set([lookup]))
      }
    }
  }

  return Object.fromEntries(Array.from(byRepo, ([root, lookups]) => [root, [...lookups]]))
}

const lastAskByRepo = new Map<string, number>()

/** Ask about each repo's watched PRs, at most once per {@link PR_WATCH_INTERVAL_MS} per repo, every
 *  lookup of a repo in the one call. */
export function refreshWatchedPullRequests(byRepo: Record<string, string[]>, now = Date.now()): Promise<void> {
  const due = Object.entries(byRepo).filter(
    ([root]) => now - (lastAskByRepo.get(root) ?? -Infinity) >= PR_WATCH_INTERVAL_MS
  )

  return Promise.all(
    due.map(([root, lookups]) => {
      lastAskByRepo.set(root, now)

      return refreshPullRequests({ [root]: lookups })
    })
  ).then(() => undefined)
}

/** Test seam. */
export function resetPrAutoSettleForTests(): void {
  lastAskByRepo.clear()
  $prAutoSettled.set({})
}
