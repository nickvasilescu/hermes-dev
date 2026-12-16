import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import { notifyError } from '@/store/notifications'
import { $activeGatewayProfile } from '@/store/profile'
import {
  $worktreeDefaults,
  loadWorktreeDefault,
  saveWorktreeDefault,
  worktreeDefaultKey,
  worktreeDefaultScope
} from '@/store/worktree-default'

import { ToggleRow } from './primitives'

/** The profile's `worktree` key (T3's default thread mode): every new chat in a git folder starts
 *  in its own worktree and branch. The same switch makes `hermes` in a terminal act as `-w`. */
export function WorktreeDefaultSetting() {
  const profile = useStore($activeGatewayProfile)
  const scope = worktreeDefaultScope(null, profile)

  const defaults = useStore($worktreeDefaults)

  useEffect(() => {
    void loadWorktreeDefault({ connectionId: '', profile })
  }, [profile])

  const on = defaults[worktreeDefaultKey(scope)]

  // Unread (or unreadable) config: no switch rather than a wrong one.
  if (on === undefined) {
    return null
  }

  return (
    <ToggleRow
      checked={on}
      description="Each new chat in a git folder gets its own branch and folder, so chats running at once never edit the same files. A folder's own Local / New worktree pick still wins. Also applies to hermes in a terminal."
      label="New worktree for every new chat"
      onChange={next =>
        void saveWorktreeDefault(scope, next).catch(err => notifyError(err, "Couldn't save the worktree default"))
      }
    />
  )
}
