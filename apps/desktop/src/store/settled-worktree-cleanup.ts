import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import { desktopGit } from '@/lib/desktop-git'
import { type HermesTree, hermesTreeOf, insideFolder } from '@/lib/worktree-paths'
import type { SessionInfo } from '@/types/hermes'

import { removeChatTree } from './chat-worktree-cleanup'
import { isLocalRow } from './chat-worktree-restore'
import { $prBranchBySession, $pullRequestsByBranch, branchPrKey } from './pull-requests'
import { $selectedStoredSessionId, $sessions } from './session'
import { $sessionDotStateById, hasLiveTurn, type SessionDotState } from './session-dot-state'
import { $sessionTiles } from './session-states'
import { $sessionTriage, sessionTriageState } from './session-triage'
import { $renamedBranches } from './worktree-branch-names'

/**
 * T3 Code's cleanup for finished work: a chat that is settled (inbox triage) and whose worktree
 * branch has a merged PR gives its worktree back. Its branch stays, and reopening the chat puts the
 * tree back (chat-worktree-restore.ts). Never a tree with changes, one another chat works in, one a
 * running turn uses, or the chat open in front of the user. Local only, where the restore exists.
 */

export type CleanupRefusal =
  | 'busy'
  | 'dirty'
  | 'gone'
  | 'no-branch'
  | 'not-local'
  | 'not-merged'
  | 'not-settled'
  | 'not-worktree'
  | 'open'
  | 'shared'

/** Where the chat stands in this window, before asking git anything. */
export interface CleanupScene {
  /** Every chat known here: one with its cwd in the tree keeps it. */
  rows: readonly Pick<SessionInfo, 'cwd' | 'id'>[]
  dots: Readonly<Record<string, SessionDotState>>
  /** Stored ids open in this window (the main chat and tiles). */
  open: ReadonlySet<string>
  settled: boolean
  local: boolean
}

export function sceneRefusal(
  row: Pick<SessionInfo, 'id'>,
  tree: HermesTree | null,
  scene: CleanupScene
): CleanupRefusal | null {
  if (!scene.local) {
    return 'not-local'
  }

  if (!tree) {
    return 'not-worktree'
  }

  if (!scene.settled) {
    return 'not-settled'
  }

  const inTree = scene.rows.filter(other => insideFolder(other.cwd ?? '', tree.tree))

  if (inTree.some(other => other.id !== row.id)) {
    return 'shared'
  }

  if ([row, ...inTree].some(other => hasLiveTurn(scene.dots[other.id] ?? 'idle'))) {
    return 'busy'
  }

  return scene.open.has(row.id) ? 'open' : null
}

/** What git and GitHub say about the tree. */
export interface TreeFacts {
  branch: null | string
  changed: number
  prMerged: boolean
  /** gh can answer for this repo (signed in, has origin): no merged PR then means not merged. */
  prKnown: boolean
  /** Every commit on the branch is in the default branch (`git branch --merged <default>`). */
  inDefault: boolean
}

export function factsRefusal(facts: null | TreeFacts): CleanupRefusal | null {
  if (!facts) {
    return 'gone'
  }

  if (facts.changed > 0) {
    return 'dirty'
  }

  if (!facts.branch) {
    return 'no-branch'
  }

  // Without PR data, a branch git sees inside the default branch is merged too.
  return facts.prMerged || (!facts.prKnown && facts.inDefault) ? null : 'not-merged'
}

function liveScene(row: SessionInfo, extra: readonly SessionInfo[], now: number): CleanupScene {
  const sessions = $sessions.get()
  const dots = $sessionDotStateById.get()
  const open = new Set($sessionTiles.get().map(tile => tile.storedSessionId))
  const selected = $selectedStoredSessionId.get()

  if (selected) {
    open.add(selected)
  }

  const triage = sessionTriageState(
    $sessionTriage.get()[sessionRowKey(row)],
    {
      dot: dots[row.id],
      lastUserMessageAt: (sessions.find(s => s.id === row.id) ?? row).last_user_message_at
    },
    now
  )

  return {
    dots,
    local: isLocalRow(row) && Boolean(desktopGit()?.worktreeRestore),
    open,
    rows: [...extra, ...sessions],
    settled: triage === 'settled'
  }
}

/** PR keys the sidebar may already hold for this chat: its stamped PR, else its branch's. */
function knownPrKeys(row: SessionInfo, tree: HermesTree, branch: null | string): string[] {
  const roots = [...new Set([row.git_repo_root || tree.root, tree.root])]
  const branches = [branch, $renamedBranches.get()[tree.tree], row.git_branch].filter((b): b is string => Boolean(b))

  return [$prBranchBySession.get()[row.id], ...roots.flatMap(root => branches.map(b => branchPrKey(root, b)))].filter(
    (key): key is string => Boolean(key)
  )
}

const storeSaysMerged = (keys: readonly string[]) => {
  const prs = $pullRequestsByBranch.get()

  return keys.some(key => prs[key]?.state === 'merged')
}

async function treeFacts(tree: HermesTree, row: SessionInfo): Promise<null | TreeFacts> {
  const status = await desktopGit()
    ?.ship?.status(tree.tree)
    .catch(() => null)

  if (!status) {
    return null
  }

  return {
    branch: status.branch,
    changed: status.changed,
    inDefault: Boolean(status.defaultBranch) && status.branch !== status.defaultBranch && status.aheadOfDefault === 0,
    prKnown: status.ghReady && status.hasOrigin,
    prMerged: status.pr?.state === 'merged' || storeSaysMerged(knownPrKeys(row, tree, status.branch))
  }
}

// `ship.status` asks gh over the network, so a settled chat whose PR is still open is asked again
// only every few minutes, sooner once the sidebar's own PR refresh shows it merged. A tree git
// refused to remove (another session's `git worktree lock`) loses the fast path: it stays merged,
// so the fast path would retry it every sweep.
const RECHECK_MS = 3 * 60_000
const MERGED_RECHECK_MS = 15_000
const checkedAt = new Map<string, number>()
const checking = new Set<string>()
const refused = new Set<string>()

export type CleanupOutcome = CleanupRefusal | 'refused' | 'removed' | 'waiting'

/** Remove a settled chat's worktree when its work is merged. `extra`: chats the sidebar lists
 *  beyond the session store (shelves, pins), which also keep a tree. */
export async function cleanUpSettledWorktree(
  row: SessionInfo,
  extra: readonly SessionInfo[] = [],
  now = Date.now()
): Promise<CleanupOutcome> {
  const tree = hermesTreeOf(row.cwd)
  const early = sceneRefusal(row, tree, liveScene(row, extra, now))

  if (early || !tree) {
    return early ?? 'not-worktree'
  }

  const elapsed = now - (checkedAt.get(tree.tree) ?? -Infinity)
  const fast = !refused.has(tree.tree) && elapsed >= MERGED_RECHECK_MS && storeSaysMerged(knownPrKeys(row, tree, null))
  const due = elapsed >= RECHECK_MS || fast

  if (checking.has(tree.tree) || !due) {
    return 'waiting'
  }

  checking.add(tree.tree)
  checkedAt.set(tree.tree, now)

  try {
    const facts = await treeFacts(tree, row)
    // Check again after git answered: the chat may have been reopened, unsettled or started a turn.
    const refusal = factsRefusal(facts) ?? sceneRefusal(row, tree, liveScene(row, extra, Date.now()))

    if (refusal) {
      return refusal
    }

    // Nobody asked for this removal, so a refusal is no error toast: the tree stays as it was.
    const removed = await removeChatTree(tree, facts!.branch, `The work is merged, so ${tree.name} was removed.`, true)

    if (!removed) {
      refused.add(tree.tree)

      return 'refused'
    }

    refused.delete(tree.tree)

    return 'removed'
  } finally {
    checking.delete(tree.tree)
  }
}

/** Run the cleanup for the settled chats the sidebar shows. */
export function sweepSettledWorktrees(settled: readonly SessionInfo[], all: readonly SessionInfo[]): void {
  for (const row of settled) {
    if (hermesTreeOf(row.cwd)) {
      void cleanUpSettledWorktree(row, all)
    }
  }
}

/** Test seam. */
export function resetSettledWorktreeCleanupForTests(): void {
  checkedAt.clear()
  checking.clear()
  refused.clear()
}
