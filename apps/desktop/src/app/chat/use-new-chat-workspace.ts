import type { WorkspaceTarget } from '@hermes/shared'
import { useStore } from '@nanostores/react'
import { computed } from 'nanostores'
import { useEffect, useMemo, useState } from 'react'

import { $apiRequestScope } from '@/api/client'
import { getCloudTarget } from '@/store/cloud-workspace'
import { repoWorktreesForCwd } from '@/store/coding-status'
import {
  $workspaceModeByFolder,
  defaultModeForFolder,
  folderKey,
  type NewChatWorkspaceMode,
  setWorkspaceModeFor
} from '@/store/new-chat-worktree'
import { $newChatCloudPicks, newChatCloudScope, setNewChatCloudPick } from '@/store/new-chat-worktree-cloud'
import { notifyError } from '@/store/notifications'
import {
  $activeGatewayProfile,
  $newChatConnectionId,
  $newChatProfile,
  $newChatRoute,
  resolveNewChatOwnerRoute
} from '@/store/profile'
import {
  $worktreeDefaults,
  loadWorktreeDefault,
  saveWorktreeDefault,
  worktreeDefaultKey,
  worktreeDefaultScope
} from '@/store/worktree-default'

export interface NewChatWorkspace {
  /** The profile's `worktree` key: every new chat in a git repo gets its own worktree. */
  alwaysWorktree: boolean
  cloud: WorkspaceTarget | undefined
  cloudOption: WorkspaceTarget | null | undefined
  /** Where this folder's new chat will work. */
  mode: NewChatWorkspaceMode
  setAlwaysWorktree: (on: boolean) => void
  setMenuOpen: (open: boolean) => void
  setMode: (mode: NewChatWorkspaceMode) => void
}

// The profile rail can pin a source without setting $newChatRoute. Resolve exactly as Send does.
const $draftRoute = computed(
  [$newChatRoute, $newChatConnectionId, $newChatProfile, $activeGatewayProfile, $apiRequestScope],
  () => resolveNewChatOwnerRoute()
)

function useCloudOption({ connectionId, cwd, profile }: ReturnType<typeof newChatCloudScope>) {
  const [open, setMenuOpen] = useState(false)
  // Every open and every change of owner gets its own probe, including A → B → A.
  const probe = useMemo(() => (open ? { connectionId, cwd, profile } : null), [connectionId, cwd, open, profile])
  const [result, setResult] = useState<{ probe: typeof probe; target: WorkspaceTarget | null }>()

  useEffect(() => {
    if (!probe) {
      return
    }

    let current = true
    void getCloudTarget(probe.cwd, probe.profile, probe.connectionId)
      .catch(() => null)
      .then(target => {
        if (current) {
          setResult({ probe, target })
        }
      })

    return () => {
      current = false
    }
  }, [probe])

  return { cloudOption: result?.probe === probe ? result.target : undefined, setMenuOpen }
}

/** Cloud is an owner-specific override of the folder's checkout pick and profile default. */
export function useNewChatWorkspace(cwd: string, profile: string): NewChatWorkspace {
  const route = useStore($draftRoute)
  const owner = useStore($newChatProfile) || profile
  const scope = worktreeDefaultScope(route, owner)
  const cloudScope = newChatCloudScope(cwd, route, owner)
  const cloud = useStore($newChatCloudPicks)[cloudScope.key]
  const { cloudOption, setMenuOpen } = useCloudOption(cloudScope)
  const picks = useStore($workspaceModeByFolder)
  const worktrees = useStore(repoWorktreesForCwd(cwd))
  const defaults = useStore($worktreeDefaults)

  // Read on every landing: another surface (`hermes config set worktree`) may have changed it.
  useEffect(() => {
    void loadWorktreeDefault({ connectionId: scope.connectionId, profile: scope.profile })
  }, [scope.connectionId, scope.profile])

  const alwaysWorktree = defaults[worktreeDefaultKey(scope)] === true
  const fallback = defaultModeForFolder(cwd, alwaysWorktree, worktrees)

  return {
    alwaysWorktree,
    cloud,
    cloudOption,
    mode: cloud ? 'cloud' : (picks[folderKey(cwd)] ?? fallback),
    setAlwaysWorktree: on =>
      void saveWorktreeDefault(scope, on).catch(err => notifyError(err, "Couldn't save the worktree default")),
    setMenuOpen,
    setMode: mode => {
      if (mode === 'cloud') {
        if (cloudOption) {
          setNewChatCloudPick(cloudScope.key, cloudOption)
        }

        return
      }

      setNewChatCloudPick(cloudScope.key, null)
      setWorkspaceModeFor(cwd, mode, fallback)
    }
  }
}
