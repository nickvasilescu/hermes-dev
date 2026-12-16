import { useStore } from '@nanostores/react'
import { HoverCard } from 'radix-ui'
import { type ComponentProps, createContext, type ReactNode, useContext, useRef, useState } from 'react'

import { AgentMark } from '@/components/ui/agent-mark'
import { menuMotionClass, menuSurfaceClass } from '@/components/ui/menu'
import type { DesktopConnectionsRegistry } from '@/global'
import type { SessionInfo } from '@/hermes'
import { pathLeaf } from '@/lib/display-path'
import { Cloud, Cpu, FolderOpen, Monitor } from '@/lib/icons'
import { displayModelName } from '@/lib/model-status-label'
import { cn } from '@/lib/utils'
import { $folderBranches, chatBranchOf, type FolderBranch } from '@/store/chat-branches'
import { $connectionsRegistry } from '@/store/connection-registry-state'
import { defaultAgentDisplayName } from '@/store/profile'
import { projectNameForCwd } from '@/store/projects'
import { $renamedBranches, rowBranch } from '@/store/worktree-branch-names'

/**
 * The card peek (after T3 Code's thread hover card): rest the pointer on an Inbox card and a small
 * card beside it names the chat, then who works on it, in which project and branch, on which
 * machine and with which model. It is information only: it takes no pointer, and pressing or
 * right-clicking the card puts it away until the pointer comes back to it.
 */

type PeekRow = Pick<
  SessionInfo,
  'cloud_workspace' | 'connection_id' | 'cwd' | 'git_branch' | 'git_repo_root' | 'model' | 'profile'
>

export interface InboxPeekLines {
  agent: string
  /** The chat's branch beside its project, when it has both. */
  branch: string
  machine: { label: string; remote: boolean }
  /** Empty when the row names no model (a Bot Chat card). */
  model: string
  /** Empty when the chat works in a plain folder. */
  project: string
}

export interface InboxPeekSources {
  folders: Record<string, FolderBranch>
  registry: DesktopConnectionsRegistry | null
  renamed: Record<string, string>
}

export function inboxPeekLines(row: PeekRow, { folders, registry, renamed }: InboxPeekSources): InboxPeekLines {
  const project = projectNameForCwd(row.cwd || '') || (row.git_repo_root ? pathLeaf(row.git_repo_root) : '')
  const { branch } = chatBranchOf(row, rowBranch({ ...row, git_branch: null }, renamed), folders)
  // A row without a connection belongs to the window's own (primary) backend.
  const connectionId = row.connection_id || registry?.primary
  const connection = registry?.connections.find(entry => entry.id === connectionId)

  return {
    agent: defaultAgentDisplayName(row.profile || 'default'),
    branch: project ? branch || '' : '',
    machine: { label: connection?.label || 'This device', remote: Boolean(connection && connection.kind !== 'local') },
    model: row.model ? displayModelName(row.model) : '',
    project
  }
}

interface PeekHandlers {
  press: () => void
  release: () => void
}

const PeekContext = createContext<null | PeekHandlers>(null)

/** Wraps a card, its context menu included; the card's own div sits in an {@link InboxPeekTrigger}. */
export function InboxPeek({ children, row, title }: { children: ReactNode; row: PeekRow; title: string }) {
  const [open, setOpen] = useState(false)
  // The focus a press leaves on the card would otherwise bring the peek straight back.
  const pressed = useRef(false)

  const handlers: PeekHandlers = {
    press: () => {
      pressed.current = true
      setOpen(false)
    },
    release: () => {
      pressed.current = false
    }
  }

  return (
    <HoverCard.Root
      closeDelay={60}
      onOpenChange={next => setOpen(next && !pressed.current)}
      open={open}
      openDelay={600}
    >
      <PeekContext.Provider value={handlers}>{children}</PeekContext.Provider>
      {open && <PeekCard row={row} title={title} />}
    </HoverCard.Root>
  )
}

type TriggerProps = ComponentProps<typeof HoverCard.Trigger>

/** The element the peek hangs off: the card's own div, inside {@link InboxPeek}. It forwards what an
 *  outer `asChild` trigger (the card's context menu) slots onto it. A press or right-click puts the
 *  peek away; only a fresh hover (the pointer entering again) brings it back, since a context menu's
 *  modal layer can fake a leave while the pointer never moved. */
export function InboxPeekTrigger({ children, onContextMenu, onPointerDown, onPointerEnter, ...slotted }: TriggerProps) {
  const handlers = useContext(PeekContext)

  return (
    <HoverCard.Trigger
      asChild
      {...slotted}
      onContextMenu={event => {
        onContextMenu?.(event)
        handlers?.press()
      }}
      onPointerDown={event => {
        onPointerDown?.(event)
        handlers?.press()
      }}
      onPointerEnter={event => {
        handlers?.release()
        onPointerEnter?.(event)
      }}
    >
      {children}
    </HoverCard.Trigger>
  )
}

function PeekCard({ row, title }: { row: PeekRow; title: string }) {
  const folders = useStore($folderBranches)
  const registry = useStore($connectionsRegistry)
  const renamed = useStore($renamedBranches)
  const lines = inboxPeekLines(row, { folders, registry, renamed })
  const MachineIcon = lines.machine.remote ? Cloud : Monitor

  return (
    <HoverCard.Portal>
      <HoverCard.Content
        align="start"
        className={cn(menuSurfaceClass, menuMotionClass, 'portal-inbox-peek z-50')}
        collisionPadding={8}
        data-slot="inbox-peek"
        side="right"
        sideOffset={10}
      >
        <div className="portal-inbox-peek-title">{title}</div>
        <div className="portal-inbox-peek-line" data-line="agent">
          <AgentMark
            connectionId={row.connection_id ?? null}
            fallback={null}
            profile={row.profile || 'default'}
            size={14}
          />
          <span>{lines.agent}</span>
        </div>
        {lines.project && (
          <div className="portal-inbox-peek-line" data-line="project">
            <FolderOpen aria-hidden />
            <span>{lines.project}</span>
            {lines.branch && <span className="portal-inbox-peek-branch">{lines.branch}</span>}
          </div>
        )}
        <div className="portal-inbox-peek-line" data-line="machine">
          <MachineIcon aria-hidden />
          <span>{lines.machine.label}</span>
        </div>
        {lines.model && (
          <div className="portal-inbox-peek-line" data-line="model">
            <Cpu aria-hidden />
            <span>{lines.model}</span>
          </div>
        )}
      </HoverCard.Content>
    </HoverCard.Portal>
  )
}
