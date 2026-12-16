import { atom } from 'nanostores'

import type { HermesGitWorktree } from '@/global'
import { desktopGit } from '@/lib/desktop-git'
import { hermesTreeOf } from '@/lib/worktree-paths'
import type { SessionInfo } from '@/types/hermes'

/**
 * The branch a chat's work lives on, read from `git worktree list` (one local git call per repo).
 * Session rows rarely carry `git_branch` / `git_repo_root`, so without this the Inbox PR chip and
 * PR auto-settle can't find most chats' PRs.
 *
 * Only LINKED worktrees count: a chat in the main checkout doesn't own whatever branch that checkout
 * is on now (every chat that ever ran there would inherit its PR, and settle when it merges).
 */
export interface FolderBranch {
  branch: string
  /** The repo's main checkout, the root PR lookups are keyed on. */
  root: string
}

export const $folderBranches = atom<Record<string, FolderBranch>>({})

/** How often one repo's worktree list is re-read, however many chats live in it. */
export const FOLDER_BRANCH_REFRESH_MS = 60_000

const slashed = (path: string) => path.trim().replace(/\\/g, '/').replace(/\/+$/, '')

const WORKTREES_DIR = /[\\/]\.worktrees[\\/]/

/** The checkout to ask about `cwd`: the repo a `.worktrees/<name>` folder sits under, else itself. */
export function repoOfFolder(cwd: string): string {
  return slashed(cwd.split(WORKTREES_DIR)[0] ?? cwd)
}

/** Linked worktree path → its branch and main checkout. Detached and main entries are left out. */
export function folderBranchesFrom(worktrees: readonly HermesGitWorktree[]): Record<string, FolderBranch> {
  const main = worktrees.find(tree => tree.isMain)?.path

  if (!main) {
    return {}
  }

  const root = slashed(main)

  return Object.fromEntries(
    worktrees
      .filter(tree => !tree.isMain && tree.branch && !tree.detached)
      .map(tree => [slashed(tree.path), { branch: tree.branch as string, root }])
  )
}

/** The linked worktree `cwd` is (or is under). */
export function folderBranchOf(
  cwd: null | string | undefined,
  byFolder: Record<string, FolderBranch>
): FolderBranch | undefined {
  const target = cwd ? slashed(cwd) : ''

  if (!target) {
    return undefined
  }

  if (byFolder[target]) {
    return byFolder[target]
  }

  // The table retains removed trees. Probe ancestors deepest first instead of scanning
  // the entire history for every chat outside a worktree or below its root.
  for (let end = target.lastIndexOf('/'); end > 0; end = target.lastIndexOf('/', end - 1)) {
    const parent = target.slice(0, end)

    if (Object.prototype.propertyIsEnumerable.call(byFolder, parent)) {
      return byFolder[parent]
    }
  }

  return undefined
}

/** What a PR lookup needs for `row`: a renamed branch wins, then the live worktree, then the row's
 *  own fields. */
export function chatBranchOf(
  row: Pick<SessionInfo, 'cloud_workspace' | 'cwd' | 'git_branch' | 'git_repo_root'>,
  renamedBranch: string | undefined,
  byFolder: Record<string, FolderBranch>
): { branch: null | string; root: null | string } {
  if (row.cloud_workspace) {
    return { branch: null, root: null }
  }

  const live = folderBranchOf(row.cwd, byFolder)

  return {
    branch: renamedBranch || live?.branch || row.git_branch || null,
    root: row.git_repo_root || live?.root || null
  }
}

const lastAskByRepo = new Map<string, number>()

/** Re-read the worktree lists of the repos these folders belong to, each at most once per
 *  {@link FOLDER_BRANCH_REFRESH_MS}. */
export async function refreshFolderBranches(cwds: readonly (null | string | undefined)[], now = Date.now()) {
  const git = desktopGit()

  if (!git?.worktreeList) {
    return
  }

  const repos = [...new Set(cwds.filter((cwd): cwd is string => Boolean(cwd?.trim())).map(repoOfFolder))].filter(
    repo => now - (lastAskByRepo.get(repo) ?? -Infinity) >= FOLDER_BRANCH_REFRESH_MS
  )

  if (!repos.length) {
    return
  }

  repos.forEach(repo => lastAskByRepo.set(repo, now))

  // A folder that isn't a git repo (a chat in the home folder) rejects: it simply has no branch.
  const lists = await Promise.all(repos.map(repo => git.worktreeList(repo).catch(() => [] as HermesGitWorktree[])))
  const current = $folderBranches.get()
  // Merged, not replaced: a tree the settled-chat cleanup removed keeps its last branch (the branch
  // itself is kept), so the chat still finds its PR.
  const next = { ...current }

  for (const list of lists) {
    Object.assign(next, folderBranchesFrom(list))
  }

  // Trees removed before this window ever listed them (a settled chat whose PR merged): the cleanup
  // recorded the branch it kept. Lazy: that store pulls in the session and notification stores.
  const { $removedWorktreeBranches } = await import('./chat-worktree-restore')

  for (const [tree, branch] of Object.entries($removedWorktreeBranches.get())) {
    const made = hermesTreeOf(tree)

    if (made && branch && !next[slashed(tree)]) {
      next[slashed(tree)] = { branch, root: slashed(made.root) }
    }
  }

  if (JSON.stringify(next) !== JSON.stringify(current)) {
    $folderBranches.set(next)
  }
}

/** Test seam. */
export function resetFolderBranchesForTests(): void {
  lastAskByRepo.clear()
  $folderBranches.set({})
}
