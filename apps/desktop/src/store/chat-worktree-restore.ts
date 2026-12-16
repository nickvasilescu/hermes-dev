import { getApiRequestConnection } from '@/api/client'
import { desktopGit } from '@/lib/desktop-git'
import { Codecs, persistentAtom } from '@/lib/persisted'
import { type HermesTree, hermesTreeOf } from '@/lib/worktree-paths'
import type { SessionInfo } from '@/types/hermes'

import { notify, notifyError } from './notifications'
import { $sessions } from './session'

/**
 * After T3 Code: a chat's worktree can go once its work is done (settled, PR merged), but its
 * branch stays, so the chat can pick up where it left off. Reopening the chat or sending to it puts
 * the worktree back at the same path on that branch before the agent runs there. Local only: the
 * Electron bridge has the restore, a remote backend's REST mirror does not.
 */

/** The branch each removed tree had, by tree path. Machine-local like the trees themselves. */
export const $removedWorktreeBranches = persistentAtom<Record<string, string>>(
  'hermes.desktop.removedWorktreeBranches',
  {},
  Codecs.stringRecord
)

export function recordRemovedWorktree(tree: string, branch: string): void {
  $removedWorktreeBranches.set({ ...$removedWorktreeBranches.get(), [tree]: branch })
}

function forgetRemovedWorktree(tree: string): void {
  const { [tree]: _restored, ...rest } = $removedWorktreeBranches.get()

  $removedWorktreeBranches.set(rest)
}

export const isLocalRow = (row: Pick<SessionInfo, 'cloud_workspace' | 'connection_id'>) =>
  !row.cloud_workspace &&
  (!row.connection_id || row.connection_id === 'local' || row.connection_id === (getApiRequestConnection() ?? 'local'))

type RestoreRow = Pick<SessionInfo, 'cloud_workspace' | 'connection_id' | 'cwd' | 'git_branch' | 'id' | 'profile'>

export type RestoreOutcome = 'failed' | 'no-branch' | 'present' | 'restored' | 'skipped'

type RestoreBridge = NonNullable<NonNullable<ReturnType<typeof desktopGit>>['worktreeRestore']>

// One restore per tree: opening a chat and sending to it can both ask in the same moment.
const restoring = new Map<string, Promise<RestoreOutcome>>()

/** The kept branch: recorded at removal, else the title rename, else the branch the chat started on. */
async function keptBranch(target: HermesTree, row: RestoreRow): Promise<string> {
  const recorded = $removedWorktreeBranches.get()[target.tree]

  if (recorded) {
    return recorded
  }

  // Lazy: the rename store pulls in the project stores, and this runs on every chat open.
  const { $renamedBranches } = await import('./worktree-branch-names')

  return $renamedBranches.get()[target.tree] || row.git_branch || ''
}

async function putBack(target: HermesTree, row: RestoreRow, restore: RestoreBridge): Promise<RestoreOutcome> {
  const branch = await keptBranch(target, row)

  if (!branch) {
    return 'skipped'
  }

  try {
    const result = await restore(target.root, target.tree, branch, { profile: row.profile || 'default' })

    if (!result.restored) {
      return result.branch ? 'present' : 'no-branch'
    }
  } catch (err) {
    notifyError(err, `Couldn't recreate ${target.name}`)

    return 'failed'
  }

  forgetRemovedWorktree(target.tree)
  notify({ kind: 'info', message: `${target.name} is back on ${branch}.`, title: 'Worktree recreated' })

  return 'restored'
}

/** Put a chat's removed worktree back before its next turn. Resolves at once for every other chat.
 *  `listed` stands in when the stored row could not be read (the resume path has both). */
export function restoreChatWorktree(
  stored: null | RestoreRow | undefined,
  listed?: null | RestoreRow
): Promise<RestoreOutcome> {
  const row = stored ?? listed
  // The pure path test first: most chats are not in a Hermes tree and must cost nothing here.
  const target = hermesTreeOf(row?.cwd)
  const restore = target && row && isLocalRow(row) ? desktopGit()?.worktreeRestore : undefined

  if (!row || !target || !restore) {
    return Promise.resolve('skipped')
  }

  let job = restoring.get(target.tree)

  if (!job) {
    job = putBack(target, row, restore).finally(() => restoring.delete(target.tree))
    restoring.set(target.tree, job)
  }

  return job
}

/** {@link restoreChatWorktree} for a stored session id (the send path knows only the id). */
export function restoreSessionWorktree(storedSessionId: null | string | undefined): Promise<RestoreOutcome> {
  const row = storedSessionId
    ? $sessions.get().find(s => s.id === storedSessionId || s._lineage_ids?.includes(storedSessionId))
    : undefined

  return restoreChatWorktree(row)
}
