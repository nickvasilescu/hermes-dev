import { desktopGit } from '@/lib/desktop-git'
import { type HermesTree, hermesTreeOf, insideFolder } from '@/lib/worktree-paths'
import type { SessionInfo } from '@/types/hermes'

import { isLocalRow, recordRemovedWorktree } from './chat-worktree-restore'
import { notify, notifyError } from './notifications'
import { removeWorktreePath } from './projects'
import { $sessions } from './session'

type DeletedRow = Pick<SessionInfo, 'connection_id' | 'cwd' | 'id'>

/** Remove a chat's clean tree, keep (and remember) its branch, and say so. False when git refused;
 *  `quiet` skips the error toast for a background sweep, which only retries later. */
export async function removeChatTree(
  target: HermesTree,
  branch: null | string,
  lead = `Removed ${target.name}.`,
  quiet = false
): Promise<boolean> {
  try {
    await removeWorktreePath(target.root, target.tree)
  } catch (err) {
    if (!quiet) {
      notifyError(err, `Couldn't remove ${target.name}`)
    }

    return false
  }

  if (branch) {
    recordRemovedWorktree(target.tree, branch)
  }

  notify({
    kind: 'success',
    message: `${lead}${branch ? ` Branch ${branch} is kept.` : ''}`,
    title: 'Worktree removed'
  })

  return true
}

/**
 * After a chat is deleted, its worktree goes with it when nothing else needs it: no other chat
 * works there and git sees no uncommitted change (the branch and its commits stay). A tree with
 * changes is kept and the toast offers to remove it anyway. Only trees New worktree made, and only
 * on this machine; a remote tree is left to that machine's sweep.
 */
export async function cleanUpChatWorktree(
  deleted: null | DeletedRow | undefined,
  listed?: null | { session: DeletedRow },
  remaining: readonly Pick<SessionInfo, 'cwd' | 'id'>[] = $sessions.get()
): Promise<'kept-dirty' | 'removed' | 'shared' | 'skipped'> {
  const row = deleted ?? listed?.session
  const target = row && isLocalRow(row) ? hermesTreeOf(row.cwd) : null
  const git = target ? desktopGit() : undefined

  if (!target || !git) {
    return 'skipped'
  }

  if (remaining.some(other => other.id !== row!.id && insideFolder(other.cwd ?? '', target.tree))) {
    return 'shared'
  }

  const status = await git.repoStatus(target.tree).catch(() => null)

  if (!status) {
    return 'skipped'
  }

  if (status.changed > 0) {
    const branch = status.branch ? ` Branch ${status.branch} is kept.` : ''

    notify({
      action: {
        label: 'Remove anyway',
        onClick: () =>
          void removeWorktreePath(target.root, target.tree, { force: true }).catch(err =>
            notifyError(err, `Couldn't remove ${target.name}`)
          )
      },
      kind: 'info',
      message: `${target.name} has ${status.changed} uncommitted change${status.changed === 1 ? '' : 's'}.${branch}`,
      title: 'Worktree kept'
    })

    return 'kept-dirty'
  }

  return (await removeChatTree(target, status.branch)) ? 'removed' : 'skipped'
}
