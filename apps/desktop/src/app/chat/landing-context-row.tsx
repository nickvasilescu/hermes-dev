import { useStore } from '@nanostores/react'
import { useEffect, useState } from 'react'

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Tip } from '@/components/ui/tooltip'
import type { HermesGitBranch } from '@/global'
import { useI18n } from '@/i18n'
import { selectDesktopPaths } from '@/lib/desktop-fs'
import { displayPath } from '@/lib/display-path'
import { Check, Cloud, FolderOpen, GitBranch, GitFork, Monitor } from '@/lib/icons'
import { refreshRepoStatus, registerRepoStatusCwd, repoStatusForCwd } from '@/store/coding-status'
import { copyFilePath, revealFile } from '@/store/file-actions'
import {
  $worktreeBaseByFolder,
  defaultWorktreeBase,
  folderKey,
  type NewChatWorkspaceMode,
  setWorktreeBase
} from '@/store/new-chat-worktree'
import { notifyError } from '@/store/notifications'
import { listRepoBranches, switchBranchInRepo } from '@/store/projects'

import { ComposerApprovalPill } from './composer/workspace-controls'
import { LandingCompareMenu } from './landing-compare-menu'
import { adoptFolder, type ChangeCwd } from './landing-folder'
import { type NewChatWorkspace, useNewChatWorkspace } from './use-new-chat-workspace'

/**
 * Under a new chat's composer (T3's "Current checkout · branch · Full access"): the folder at the
 * start, the branch, the models to compare and the approval mode at the end, each its own menu.
 * Folder and branch show only with a project; the compare and approval pills always do. It sits
 * after the composer in the dock by CSS order, so the composer itself is untouched.
 */
export function LandingContextRow({
  cwd,
  onChangeCwd,
  profile
}: {
  cwd: string
  onChangeCwd?: ChangeCwd
  profile: string
}) {
  return (
    <div className="landing-context" data-slot="landing-context">
      {cwd && <LandingFolderMenu cwd={cwd} onChangeCwd={onChangeCwd} />}
      <span aria-hidden className="landing-context-gap" />
      {cwd && <LandingWorkspaceControls cwd={cwd} profile={profile} />}
      <LandingCompareMenu profile={profile} />
      <ComposerApprovalPill disabled={false} profile={profile} />
    </div>
  )
}

function LandingFolderMenu({ cwd, onChangeCwd }: { cwd: string; onChangeCwd?: ChangeCwd }) {
  const { t } = useI18n()
  const changeFolder = async () => {
    const [dir] = await selectDesktopPaths({
      defaultPath: cwd,
      directories: true,
      multiple: false,
      title: 'Change folder'
    })

    if (dir) {
      await adoptFolder(dir, onChangeCwd)
    }
  }

  return (
    <DropdownMenu>
      <Tip label={displayPath(cwd)}>
        <DropdownMenuTrigger asChild>
          <button className="landing-context-pill" type="button">
            <FolderOpen aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{displayPath(cwd)}</span>
          </button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="start" className="w-64 p-1" sideOffset={6}>
        <DropdownMenuItem disabled={!onChangeCwd} onSelect={() => void changeFolder()}>
          <FolderOpen className="size-3.5 opacity-70" />
          <span>Change folder…</span>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void copyFilePath(cwd)}>{t.fileMenu.copyPath}</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => void revealFile(cwd)}>{t.fileMenu.revealFileManager}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const WORKSPACE_MODES: { description: string; icon: typeof Monitor; label: string; mode: NewChatWorkspaceMode }[] = [
  { description: 'Work in this checkout', icon: Monitor, label: 'Local', mode: 'local' },
  {
    description: 'Its own branch and folder, so chats running at once never collide',
    icon: GitFork,
    label: 'New worktree',
    mode: 'worktree'
  },
  { description: 'Work in a separate cloud sandbox', icon: Cloud, label: 'Cloud sandbox', mode: 'cloud' }
]

function LandingWorkspaceControls({ cwd, profile }: { cwd: string; profile: string }) {
  const status = useStore(repoStatusForCwd(cwd))
  const workspace = useNewChatWorkspace(cwd, profile)
  const { cloud, mode } = workspace

  useEffect(() => registerRepoStatusCwd(cwd), [cwd])

  // A missing git probe must not hide an active cloud pick or its way back to Local.
  if (!cloud && !status?.branch && !status?.detached) {
    return null
  }

  return (
    <>
      <LandingWorkspaceModeMenu workspace={workspace} />
      {cloud ? (
        <Tip label={`${cloud.label} · ${cloud.repository} · ${cloud.base}`}>
          <span className="inline-flex min-w-0 items-center gap-1.5" data-slot="landing-cloud-base">
            <GitBranch aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">From {cloud.base}</span>
          </span>
        </Tip>
      ) : (
        <LandingBranchMenu cwd={cwd} worktree={mode === 'worktree'} />
      )}
    </>
  )
}

function cloudHint(target: NewChatWorkspace['cloudOption']): string {
  if (target === undefined) {
    return 'Checking this folder…'
  }

  return target
    ? `${target.label} · ${target.repository} · From ${target.base}`
    : 'Unavailable for this folder and agent. Check the cloud sandbox configuration.'
}

function LandingWorkspaceModeMenu({ workspace }: { workspace: NewChatWorkspace }) {
  const { alwaysWorktree, cloudOption, mode, setAlwaysWorktree, setMenuOpen, setMode } = workspace
  const current = WORKSPACE_MODES.find(entry => entry.mode === mode) ?? WORKSPACE_MODES[0]
  const Icon = current.icon

  return (
    <DropdownMenu onOpenChange={setMenuOpen}>
      <Tip label={current.description}>
        <DropdownMenuTrigger asChild>
          <button className="landing-context-pill" data-mode={mode} data-slot="landing-workspace-mode" type="button">
            <Icon aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{current.label}</span>
          </button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="w-72 p-1" sideOffset={6}>
        {WORKSPACE_MODES.map(entry => (
          <DropdownMenuItem
            disabled={entry.mode === 'cloud' && !cloudOption}
            key={entry.mode}
            onSelect={() => setMode(entry.mode)}
          >
            <entry.icon className="size-3.5 shrink-0 opacity-70" />
            <span className="grid min-w-0 flex-1">
              <span>{entry.label}</span>
              <span className="text-[0.6875rem] text-(--ui-text-tertiary) wrap-anywhere">
                {entry.mode === 'cloud' ? cloudHint(cloudOption) : entry.description}
              </span>
            </span>
            {entry.mode === mode && <Check className="size-3.5 opacity-80" />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuCheckboxItem
          checked={alwaysWorktree}
          data-slot="landing-worktree-default"
          onCheckedChange={on => setAlwaysWorktree(on === true)}
        >
          <span className="grid min-w-0 flex-1">
            <span>New worktree for every new chat</span>
            <span className="text-[0.6875rem] text-(--ui-text-tertiary)">
              In any git folder you haven't set yourself. Also applies to hermes in a terminal.
            </span>
          </span>
        </DropdownMenuCheckboxItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The checked-out branch, and a switch to another local one; in New worktree mode, the branch the
 *  worktree starts from (nothing is switched in the shared checkout). Hidden outside a git repo
 *  (and on a remote backend, where the window has no git of its own to ask). */
function LandingBranchMenu({ cwd, worktree }: { cwd: string; worktree: boolean }) {
  const status = useStore(repoStatusForCwd(cwd))
  const pickedBase = useStore($worktreeBaseByFolder)[folderKey(cwd)]
  const [branches, setBranches] = useState<HermesGitBranch[] | null>(null)

  if (!status?.branch && !status?.detached) {
    return null
  }

  if (worktree) {
    return (
      <LandingBaseMenu
        base={pickedBase || defaultWorktreeBase(status) || 'HEAD'}
        cwd={cwd}
        trunk={status.defaultBranch}
      />
    )
  }

  const current = status.branch || 'detached'

  const load = (open: boolean) => {
    if (open) {
      void listRepoBranches(cwd)
        .then(list => setBranches(list.filter(branch => !branch.isRemote)))
        .catch(() => setBranches([]))
    }
  }

  const switchTo = async (name: string) => {
    try {
      await switchBranchInRepo(cwd, name)
    } catch (err) {
      notifyError(err, `Couldn't switch to ${name}`)
    }

    await refreshRepoStatus(cwd)
  }

  return (
    <DropdownMenu onOpenChange={load}>
      <Tip label={current}>
        <DropdownMenuTrigger asChild>
          <button className="landing-context-pill" type="button">
            <GitBranch aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">{current}</span>
          </button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="max-h-80 w-64 overflow-y-auto p-1" sideOffset={6}>
        <DropdownMenuLabel className="text-[0.6875rem] font-normal text-(--ui-text-tertiary)">
          Switch branch
        </DropdownMenuLabel>
        {branches === null && <DropdownMenuItem disabled>Loading…</DropdownMenuItem>}
        {branches?.map(branch => (
          <DropdownMenuItem
            // A branch checked out in another worktree can't be checked out here too.
            disabled={Boolean(branch.worktreePath) && !branch.checkedOut}
            key={branch.name}
            onSelect={() => branch.name !== status.branch && void switchTo(branch.name)}
          >
            <span className="min-w-0 flex-1 truncate">{branch.name}</span>
            {branch.name === status.branch && <Check className="size-3.5 opacity-80" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** New worktree mode: which local branch the chat's worktree branches from (the folder's own branch
 *  until another is picked). Only the pick changes; the shared checkout stays where it is. */
function LandingBaseMenu({ base, cwd, trunk }: { base: string; cwd: string; trunk: null | string }) {
  const [branches, setBranches] = useState<HermesGitBranch[] | null>(null)

  const load = (open: boolean) => {
    if (open) {
      void listRepoBranches(cwd)
        .then(list => setBranches(list.filter(branch => !branch.isRemote)))
        .catch(() => setBranches([]))
    }
  }

  return (
    <DropdownMenu onOpenChange={load}>
      <Tip label={`New worktree from ${base}`}>
        <DropdownMenuTrigger asChild>
          <button className="landing-context-pill" data-slot="landing-worktree-base" type="button">
            <GitBranch aria-hidden className="size-3.5 shrink-0" />
            <span className="truncate">From {base}</span>
          </button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="max-h-80 w-64 overflow-y-auto p-1" sideOffset={6}>
        <DropdownMenuLabel className="text-[0.6875rem] font-normal text-(--ui-text-tertiary)">
          Branch the worktree from
        </DropdownMenuLabel>
        {trunk && (
          <DropdownMenuItem data-trunk="" onSelect={() => setWorktreeBase(cwd, null)}>
            <span className="min-w-0 flex-1 truncate">origin/{trunk}</span>
            <span className="text-[0.6875rem] text-(--ui-text-tertiary)">latest</span>
            {base === `origin/${trunk}` && <Check className="size-3.5 opacity-80" />}
          </DropdownMenuItem>
        )}
        {branches === null && <DropdownMenuItem disabled>Loading…</DropdownMenuItem>}
        {branches?.map(branch => (
          <DropdownMenuItem key={branch.name} onSelect={() => setWorktreeBase(cwd, branch.name)}>
            <span className="min-w-0 flex-1 truncate">{branch.name}</span>
            {branch.name === base && <Check className="size-3.5 opacity-80" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
