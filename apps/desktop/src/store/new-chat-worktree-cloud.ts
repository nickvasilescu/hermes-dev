import type { WorkspaceTarget } from '@hermes/shared'
import { atom } from 'nanostores'

import { folderKey, worktreeBaseFor } from './new-chat-worktree'
import type { SessionOwnerRoute } from './session-request-router'

// Cloud is an explicit opt-in, never a persisted folder preference or a profile default.
// Keep the selected repository and base too: a changed mapping needs another explicit pick.
export const $newChatCloudPicks = atom<Record<string, WorkspaceTarget>>({})

export function newChatCloudScope(cwd: string, route: SessionOwnerRoute | null, profile: string) {
  const connectionId = route?.connectionId ?? null
  const owner = route?.targetProfile || route?.profile || profile
  const key = JSON.stringify([connectionId, owner, folderKey(cwd) || cwd])

  return { connectionId, cwd, key, profile: owner }
}

export interface CompareWorkspace {
  readonly base: null | string
  readonly cloud: Readonly<WorkspaceTarget> | null
  readonly scopeKey: string
}

/** Null is an explicit non-cloud decision, not permission to read the picker again. */
export function captureCompareWorkspace(
  cwd: string,
  route: SessionOwnerRoute | null,
  profile: string
): CompareWorkspace {
  const { key } = newChatCloudScope(cwd, route, profile)
  const picked = $newChatCloudPicks.get()[key]

  return Object.freeze({
    base: cwd ? worktreeBaseFor(folderKey(cwd)) : null,
    cloud: picked ? Object.freeze({ ...picked }) : null,
    scopeKey: key
  })
}

export function setNewChatCloudPick(key: string, target: WorkspaceTarget | null): void {
  const picks = { ...$newChatCloudPicks.get() }

  if (target) {
    picks[key] = target
  } else {
    delete picks[key]
  }

  $newChatCloudPicks.set(picks)
}
