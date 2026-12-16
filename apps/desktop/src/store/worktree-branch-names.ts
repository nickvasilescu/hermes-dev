import { atom } from 'nanostores'

import { desktopGit } from '@/lib/desktop-git'
import type { SessionInfo } from '@/types/hermes'

import { refreshRepoStatus } from './coding-status'
import { folderKey } from './new-chat-worktree'
import { $sessions } from './session'

/**
 * After T3: a new chat's worktree starts on a throwaway `hermes/<hex>` branch (it must exist before
 * the first turn), and is renamed to a readable `hermes/<words>` once the chat has its title (Hermes
 * titles a chat from its first message). Renames in one repo run one at a time (T3's per-repo lock).
 * If the app closes first, the branch was pushed, or git refuses, the branch keeps its temp name.
 */
const TEMP_BRANCH = /^hermes\/[0-9a-f]{8}$/
const MAX_SLUG = 40

/** `hermes/<words from the title>`, cut at a word boundary; '' when the title has no usable words. */
export function branchNameFromTitle(title: string): string {
  const words = title
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)

  let slug = ''

  for (const word of words) {
    const next = slug ? `${slug}-${word}` : word

    if (next.length > MAX_SLUG) {
      break
    }

    slug = next
  }

  const name = slug || (words[0] ?? '').slice(0, MAX_SLUG)

  return name ? `hermes/${name}` : ''
}

// The branch each renamed tree now has. The backend records a session's git_branch once, at its start,
// so cards that show the branch read this first. Keyed by tree path, which is unique per chat.
const STORAGE_KEY = 'hermes.desktop.worktreeBranchRenames'

function loadRenames(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}')

    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {}
  } catch {
    return {}
  }
}

export const $renamedBranches = atom<Record<string, string>>(loadRenames())

/** The branch a chat's row should show: the renamed one when this window renamed it. */
export function rowBranch(
  row: Pick<SessionInfo, 'cloud_workspace' | 'cwd' | 'git_branch'>,
  renamed: Record<string, string>
): string {
  if (row.cloud_workspace) {
    return ''
  }

  return (row.cwd && renamed[folderKey(row.cwd)]) || row.git_branch || ''
}

function recordRename(tree: string, branch: string): void {
  const next = { ...$renamedBranches.get(), [folderKey(tree)]: branch }

  $renamedBranches.set(next)

  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Storage full or blocked: the card shows the new name until the window reloads.
  }
}

interface PendingRename {
  branch: string
  repo: string
  tree: string
}

const pending = new Map<string, PendingRename>()
const queueByRepo = new Map<string, Promise<void>>()
let stopWatching: (() => void) | null = null

async function rename(job: PendingRename, title: string): Promise<void> {
  const git = desktopGit()
  const target = branchNameFromTitle(title)

  if (!git?.branchRename || !target) {
    return
  }

  // Only the temp branch, and only while the tree still has it checked out.
  if ((await git.repoStatus(job.tree))?.branch !== job.branch) {
    return
  }

  try {
    const { branch } = await git.branchRename(job.tree, job.branch, target)

    if (branch && branch !== job.branch) {
      recordRename(job.tree, branch)
    }
  } catch {
    // Pushed already, or git refused: the temp name stays, as in T3.
  }

  await refreshRepoStatus(job.tree)
}

function enqueue(job: PendingRename, title: string): void {
  const prior = queueByRepo.get(job.repo) ?? Promise.resolve()
  const next = prior.then(() => rename(job, title))

  queueByRepo.set(job.repo, next)
  void next.finally(() => queueByRepo.get(job.repo) === next && queueByRepo.delete(job.repo))
}

function onSessions(rows: readonly SessionInfo[]): void {
  for (const row of rows) {
    const job = !row.cloud_workspace && row.cwd ? pending.get(folderKey(row.cwd)) : undefined
    // The first-message placeholder ('derived') is replaced by the model's title moments later.
    const title = row.title_source === 'derived' ? '' : row.title?.trim()

    if (job && title) {
      pending.delete(job.tree)
      enqueue(job, title)
    }
  }

  if (pending.size === 0) {
    stopWatching?.()
    stopWatching = null
  }
}

/** Renames `branch` (made for the new chat in `tree`) once that chat's row has a title. Local
 *  backends only: a remote backend's git has no rename. */
export function renameWorktreeBranchOnTitle(tree: string, repo: string, branch: string): void {
  const key = folderKey(tree)

  if (!key || !TEMP_BRANCH.test(branch) || !desktopGit()?.branchRename) {
    return
  }

  pending.set(key, { branch, repo: folderKey(repo), tree: key })
  stopWatching ??= $sessions.listen(onSessions)
  onSessions($sessions.get())
}
