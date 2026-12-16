import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import { PrTag } from '@/app/chat/pr-tag'
import type { SessionInfo } from '@/hermes'
import { inboxPrHint, uncommittedTally } from '@/lib/inbox-pr-hint'
import { $folderBranches, chatBranchOf, type FolderBranch, refreshFolderBranches } from '@/store/chat-branches'
import { $repoStatusByCwd } from '@/store/coding-status'
import {
  $prBranchBySession,
  $pullRequestsByBranch,
  chatPrKey,
  cloudLinkedPr,
  refreshPullRequests
} from '@/store/pull-requests'
import { $shipStatusByCwd } from '@/store/ship-status-cache'
import { $renamedBranches, rowBranch } from '@/store/worktree-branch-names'

/** The PR key a card asks about and reads: a stamped PR, else its (renamed or live worktree) branch. */
function inboxPrKey(
  row: SessionInfo,
  stamps: Record<string, string>,
  renamed: Record<string, string>,
  folders: Record<string, FolderBranch>
): null | string {
  if (row.cloud_workspace) {
    return null
  }

  const { branch, root } = chatBranchOf(row, rowBranch({ cwd: row.cwd, git_branch: null }, renamed), folders)

  return chatPrKey(row, stamps, branch, root)
}

/** The card's second line: its PR (state, number, CI dot) and the step it waits on, an
 *  `uncommitted` mark when the folder has work git hasn't recorded, then the branch or preview. */
export function InboxCardDetail({ detail, row }: { detail: string; row: SessionInfo }) {
  const prs = useStore($pullRequestsByBranch)
  const stamps = useStore($prBranchBySession)
  const renamed = useStore($renamedBranches)
  const folders = useStore($folderBranches)
  const repoByCwd = useStore($repoStatusByCwd)
  const shipByCwd = useStore($shipStatusByCwd)
  const key = inboxPrKey(row, stamps, renamed, folders)
  const pr = key ? prs[key] : cloudLinkedPr(row)
  const folder = row.cloud_workspace ? null : row.cwd?.trim()
  const shipStatus = folder ? shipByCwd[folder] : undefined
  const hint = pr ? inboxPrHint(pr, shipStatus?.pr, shipStatus?.behindBase) : null
  const tally = folder ? uncommittedTally(folder, repoByCwd, shipByCwd) : null

  if (!pr && !detail && !tally) {
    return null
  }

  return (
    <div className="portal-inbox-detail" data-slot="inbox-card-detail">
      {pr && <PrTag className="mr-1.5 inline-flex align-middle" pr={pr} />}
      {hint && (
        <span className="portal-inbox-hint" data-hint={hint.id} data-tone={hint.tone}>
          {hint.label}
        </span>
      )}
      {tally && (
        <span className="portal-inbox-hint portal-inbox-uncommitted" data-slot="inbox-card-uncommitted">
          {tally.added > 0 || tally.removed > 0 ? (
            <>
              <span className="portal-inbox-diff-add">+{tally.added}</span>{' '}
              <span className="portal-inbox-diff-remove">−{tally.removed}</span>
            </>
          ) : (
            `${tally.changed} uncommitted`
          )}
        </span>
      )}
      {detail && <span>{detail}</span>}
    </div>
  )
}

/** Ask GitHub about the PRs of the cards on screen (TTL-cached and shared with every other badge),
 *  so the Inbox shows which agent's work is open, green, failing or merged. */
export function useInboxPullRequests(rows: readonly SessionInfo[]): void {
  const stamps = useStore($prBranchBySession)
  const renamed = useStore($renamedBranches)
  const folders = useStore($folderBranches)
  const byRepo: Record<string, string[]> = {}

  const hostRows = rows.filter(row => !row.cloud_workspace)

  for (const row of hostRows) {
    // The same key the card reads, renamed branch included, so what it shows is what was asked.
    const [root, lookup] = inboxPrKey(row, stamps, renamed, folders)?.split('\n') ?? []

    if (root && lookup && !byRepo[root]?.includes(lookup)) {
      byRepo[root] = [...(byRepo[root] ?? []), lookup]
    }
  }

  const query = JSON.stringify(Object.entries(byRepo).sort(([a], [b]) => a.localeCompare(b)))
  const cwds = JSON.stringify([...new Set(hostRows.map(row => row.cwd?.trim()).filter(Boolean))].sort())

  useEffect(() => {
    void refreshFolderBranches(JSON.parse(cwds) as string[])
  }, [cwds])

  useEffect(() => {
    if (query !== '[]') {
      void refreshPullRequests(Object.fromEntries(JSON.parse(query) as [string, string[]][]))
    }
  }, [query])
}
