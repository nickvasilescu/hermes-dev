import './landing-workspace.css'

import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { type ReactNode, useEffect, useState } from 'react'

import { Codicon } from '@/components/ui/codicon'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { selectDesktopPaths } from '@/lib/desktop-fs'
import { displayPath, pathLeaf } from '@/lib/display-path'
import { Check, FolderOpen, Plus } from '@/lib/icons'
import { isSamePath } from '@/lib/path-compare'
import { $newChatLandingShown } from '@/store/new-chat-landing'
import { notify, notifyError } from '@/store/notifications'
import { $activeGatewayProfile, $newChatRoute, $profiles, defaultAgentDisplayName } from '@/store/profile'
import {
  $projectTree,
  openProjectCreate,
  projectIdForCwd,
  projectNameForCwd,
  projectRootCwd,
  refreshProjectTree,
  requestStartHomeSession,
  setActiveProject
} from '@/store/projects'

import { useNewcomerHeading } from './landing'
import { LandingContextRow } from './landing-context-row'
import { adoptFolder, type ChangeCwd } from './landing-folder'
import { openAgentPicker } from './sidebar/portal/portal-agent-picker'

/**
 * A new chat's landing, after T3 Code: one centred question that names the project ("What should
 * we build in acme-web?" / "What should we work on?"), each name one click to change, and a quiet
 * line under it. Under the composer the context row (landing-context-row.tsx) names the folder,
 * branch and approval mode. A newcomer's welcome or check-in keeps the heading; the project then
 * rides on the quiet line alone.
 */
export function LandingWorkspace({
  cwd,
  landing,
  onChangeCwd
}: {
  cwd?: null | string
  /** The composer's landing: all of this shows only on a new chat's centred landing. */
  landing?: unknown
  onChangeCwd?: ChangeCwd
}) {
  const route = useStore($newChatRoute)
  const activeProfile = useStore($activeGatewayProfile)
  const profile = route?.targetProfile || route?.profile || activeProfile || 'default'
  const shown = Boolean(landing)

  useEffect(() => {
    if (!shown) {
      return
    }

    $newChatLandingShown.set(true)

    return () => $newChatLandingShown.set(false)
  }, [shown])

  if (!shown) {
    return null
  }

  const folder = (cwd ?? '').trim()

  return (
    <>
      <LandingHeading cwd={folder} onChangeCwd={onChangeCwd} profile={profile} />
      <LandingContextRow cwd={folder} onChangeCwd={onChangeCwd} profile={profile} />
      <GithubCloneDialog onChangeCwd={onChangeCwd} />
    </>
  )
}

function LandingHeading({ cwd, onChangeCwd, profile }: { cwd: string; onChangeCwd?: ChangeCwd; profile: string }) {
  const newcomer = useNewcomerHeading()
  // Only someone with several agents needs telling which one this chat is with.
  const manyAgents = useStore($profiles).length > 1
  const project = cwd ? projectNameForCwd(cwd) || pathLeaf(cwd) : ''

  const projectLink = (
    <LandingProjectMenu className="landing-heading-link" cwd={cwd} onChangeCwd={onChangeCwd}>
      {project}
    </LandingProjectMenu>
  )

  if (newcomer) {
    return (
      <div className="landing-workspace" data-slot="landing-workspace" data-under-greeting="">
        <p className="landing-subline">
          {cwd ? <>In {projectLink}</> : <NoProjectLink cwd={cwd} onChangeCwd={onChangeCwd} />}
        </p>
      </div>
    )
  }

  const who = manyAgents ? (
    <button className="landing-heading-link" onClick={openAgentPicker} type="button">
      {defaultAgentDisplayName(profile)}
    </button>
  ) : (
    'we'
  )

  return (
    <div className="landing-workspace" data-slot="landing-workspace">
      <h1 className="discovery-welcome-title landing-heading">
        What should {who} {cwd ? <>build in {projectLink}?</> : 'work on?'}
      </h1>
      <p className="landing-subline">
        {cwd ? (
          <button className="landing-subline-link" onClick={() => requestStartHomeSession()} type="button">
            or start without a project
          </button>
        ) : (
          <NoProjectLink cwd={cwd} onChangeCwd={onChangeCwd} />
        )}
      </p>
    </div>
  )
}

function NoProjectLink({ cwd, onChangeCwd }: { cwd: string; onChangeCwd?: ChangeCwd }) {
  return (
    <LandingProjectMenu className="landing-subline-link" cwd={cwd} onChangeCwd={onChangeCwd} strong>
      No project
    </LandingProjectMenu>
  )
}

function LandingProjectMenu({
  children,
  className,
  cwd,
  onChangeCwd,
  strong
}: {
  children: ReactNode
  className: string
  cwd: string
  onChangeCwd?: ChangeCwd
  /** Full ink, as T3's lone "No project" line. */
  strong?: boolean
}) {
  const projects = useStore($projectTree)
  const github = typeof window === 'undefined' ? undefined : window.hermesDesktop?.git?.github
  const projectId = cwd ? projectIdForCwd(cwd) : null

  const pickable = projects
    .filter(project => !project.isNoProject)
    .map(project => ({ cwd: projectRootCwd(project), project }))
    .filter(entry => Boolean(entry.cwd))

  const openFolder = async () => {
    const [dir] = await selectDesktopPaths({ directories: true, multiple: false, title: 'Open folder' })

    if (dir) {
      await adoptFolder(dir, onChangeCwd)
    }
  }

  return (
    <DropdownMenu onOpenChange={open => open && void refreshProjectTree().catch(() => undefined)}>
      <DropdownMenuTrigger asChild>
        <button className={className} data-strong={strong ? '' : undefined} disabled={!onChangeCwd} type="button">
          {children}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="center" className="w-72 p-1" sideOffset={6}>
        {cwd && (
          <DropdownMenuLabel className="truncate font-mono text-[0.6875rem] font-normal text-(--ui-text-tertiary)">
            {displayPath(cwd)}
          </DropdownMenuLabel>
        )}
        <DropdownMenuItem onSelect={() => cwd && requestStartHomeSession()}>
          <Codicon className="opacity-70" name="circle-outline" size="0.875rem" />
          <span className="min-w-0 flex-1 truncate">No project</span>
          {!cwd && <Check className="size-3.5 opacity-80" />}
        </DropdownMenuItem>
        {pickable.slice(0, 12).map(({ cwd: root, project }) => (
          <DropdownMenuItem
            key={project.id}
            onSelect={() => {
              if (cwd && isSamePath(root, cwd)) {
                return
              }

              if (!project.isAuto) {
                void setActiveProject(project.id).catch(() => undefined)
              }

              void onChangeCwd?.(root)
            }}
          >
            <FolderOpen className="size-3.5 opacity-70" />
            <span className="min-w-0 flex-1 truncate">{project.label}</span>
            {project.id === projectId && <Check className="size-3.5 opacity-80" />}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => void openFolder()}>
          <FolderOpen className="size-3.5 opacity-70" />
          <span>Open folder…</span>
        </DropdownMenuItem>
        {github && (
          <DropdownMenuItem onSelect={() => $githubCloneOpen.set(true)}>
            <Codicon className="opacity-70" name="github" size="0.875rem" />
            <span>Clone from GitHub…</span>
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => openProjectCreate()}>
          <Plus className="size-3.5 opacity-70" />
          <span>New project…</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const $githubCloneOpen = atom(false)

interface GithubRepo {
  description: string
  isPrivate: boolean
  nameWithOwner: string
  updatedAt: string
}

/** Your GitHub repos (gh's own sign-in), newest first. Picking one clones it into ~/code, or reuses
 *  the folder already there, and makes it this chat's project. */
function GithubCloneDialog({ onChangeCwd }: { onChangeCwd?: ChangeCwd }) {
  const open = useStore($githubCloneOpen)
  const [repos, setRepos] = useState<GithubRepo[] | null>(null)
  const [error, setError] = useState('')
  const [cloning, setCloning] = useState('')

  useEffect(() => {
    const github = window.hermesDesktop?.git?.github

    if (!open || !github || repos) {
      return
    }

    github
      .repos()
      .then(setRepos)
      .catch(err => setError(err instanceof Error ? err.message : String(err)))
  }, [open, repos])

  const clone = async (name: string) => {
    const github = window.hermesDesktop?.git?.github

    if (!github || cloning) {
      return
    }

    setCloning(name)

    try {
      const dir = await github.clone(name)
      $githubCloneOpen.set(false)
      await adoptFolder(dir, onChangeCwd)
      notify({ kind: 'success', message: `${name} is ready in ${displayPath(dir)}.`, title: 'Project set' })
    } catch (err) {
      notifyError(err, `Couldn't clone ${name}`)
    } finally {
      setCloning('')
    }
  }

  return (
    <Dialog onOpenChange={next => !cloning && $githubCloneOpen.set(next)} open={open}>
      <DialogContent bodyClassName="p-0" className="portal-agent-picker max-w-md" showCloseButton={false}>
        <DialogTitle className="sr-only">Clone from GitHub</DialogTitle>
        <DialogDescription className="sr-only">Pick a repo to clone into ~/code.</DialogDescription>
        <Command className="portal-agent-picker-command" loop>
          <CommandInput autoFocus disabled={Boolean(cloning)} placeholder="Search your GitHub repos" />
          <CommandList className="portal-agent-picker-list">
            {repos === null && !error && <div className="landing-workspace-note">Loading your repos…</div>}
            {error && <div className="landing-workspace-note">{error}</div>}
            {repos && <CommandEmpty>No repo by that name.</CommandEmpty>}
            {repos && (
              <CommandGroup heading={cloning ? `Cloning ${cloning}…` : 'Clone into ~/code'}>
                {repos.map(repo => (
                  <CommandItem
                    className="portal-agent-picker-item"
                    disabled={Boolean(cloning)}
                    key={repo.nameWithOwner}
                    onSelect={() => void clone(repo.nameWithOwner)}
                    value={`${repo.nameWithOwner} ${repo.description}`}
                  >
                    <Codicon className="opacity-70" name={repo.isPrivate ? 'lock' : 'repo'} size="0.9rem" />
                    <span className="portal-agent-picker-name">{repo.nameWithOwner}</span>
                    {repo.description && <span className="portal-agent-picker-meta">{repo.description}</span>}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  )
}
