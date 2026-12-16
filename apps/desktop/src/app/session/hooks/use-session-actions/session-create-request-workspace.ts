import type { WorkspaceMode } from '@/contrib/types'
import { provisionNewChatWorktree } from '@/store/new-chat-worktree'
import { $newChatCloudPicks, type CompareWorkspace, newChatCloudScope } from '@/store/new-chat-worktree-cloud'
import type { AgentProfileRoute } from '@/store/profile'

import { desktopSessionCreateParams, draftSessionProfile } from './session-create-request'

interface WorkspaceCreate {
  compare?: CompareWorkspace
  cwd: string
  legacyProfileIntent: boolean
  profile: string | undefined
  route: AgentProfileRoute | null
  tile?: WorkspaceMode
}

/** All first sends (including background comparisons) and new-session tiles share a single
 *  decision. Capture Cloud before any await: it wins even over a comparison's forced worktree. */
export async function workspaceCreateParams({
  compare,
  cwd,
  legacyProfileIntent,
  profile,
  route,
  tile
}: WorkspaceCreate) {
  const requestedProfile = route?.profile || profile || draftSessionProfile()
  const scope = newChatCloudScope(cwd, route, requestedProfile)

  if (compare && compare.scopeKey !== scope.key) {
    throw new Error('The comparison workspace changed. Choose the folder and agent again before sending.')
  }

  const picked = compare ? compare.cloud : $newChatCloudPicks.get()[scope.key]
  const sessionCwd = picked || tile ? cwd : await provisionNewChatWorktree(cwd, route, scope.profile, compare)
  const params = await desktopSessionCreateParams(
    sessionCwd,
    route,
    requestedProfile,
    legacyProfileIntent,
    tile !== 'bots'
  )

  if (picked) {
    const { getCloudTarget } = await import('@/store/cloud-workspace')
    const target = await getCloudTarget(cwd, scope.profile, scope.connectionId)

    if (!target) {
      throw new Error('Cloud sandbox is unavailable for this folder and agent. Check the setup or choose Local.')
    }

    if (target.backend !== picked.backend || target.repository !== picked.repository || target.base !== picked.base) {
      throw new Error('The cloud sandbox configuration changed. Choose the workspace again before sending.')
    }

    params.execution_target = picked.backend
    params.execution_repository = picked.repository
    params.execution_base = picked.base
    params.cwd_explicit = true
  }

  return { params, sessionCwd }
}
