import { useStore } from '@nanostores/react'
import { useEffect, useId, useState } from 'react'

import { CloudHeader } from '@/app/fork/cloud-workspace/header'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Tip } from '@/components/ui/tooltip'
import type { HermesShipPr } from '@/global'
import {
  needsDefaultBranchConfirm,
  resolveShipAction,
  shipActionTone,
  type ShipMenuId,
  type ShipMenuItem,
  shipMenuItems,
  type ShipQuickAction,
  type ShipStep,
  updateBase
} from '@/lib/ship-action'
import { SHIP_COPY as C } from '@/lib/ship-copy'
import { useCloudSession } from '@/store/cloud-workspace'
import { revealReview } from '@/store/review'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { $focusedWorkspaceCwd } from '@/store/session-states'
import {
  $shipDialog,
  $shipPrCardNudge,
  clearShipSuccess,
  closeShipDialog,
  openShipDialog,
  PR_CARD_NUDGE_TTL_MS,
  registerShipCwd,
  shipBusyFor,
  shipBusyStartFor,
  type ShipDialogKind,
  shipStatusFor,
  shipSuccessFor
} from '@/store/ship'

import { PrWatchToggle } from './pr-watch-toggle'
import { ShipDialogs } from './ship-dialogs'
import {
  runShipSteps,
  shipCleanUp,
  type ShipContext,
  shipDisableAutoMerge,
  shipFixChecks,
  shipMarkReady,
  shipPull,
  shipResolveConflicts,
  shipUpdateBranch
} from './ship-flows'
import { ChecksDot, prStateKey, ShipPrCard } from './ship-pr-card'
import { useTurnEndPanels } from './use-turn-end-panels'

const QUICK_ICON: Record<ShipQuickAction['kind'], string> = {
  cleanup: 'check-all',
  fixChecks: 'tools',
  hint: 'git-commit',
  merge: 'git-merge',
  publish: 'repo-push',
  pull: 'cloud-download',
  run: 'git-commit',
  update: 'sync',
  viewPr: 'git-pull-request'
}

const MENU_ICON: Record<ShipMenuId, string> = {
  cancelAutoMerge: 'circle-slash',
  cleanup: 'check-all',
  commit: 'git-commit',
  createPr: 'git-pull-request-create',
  fixChecks: 'tools',
  merge: 'git-merge',
  newBranch: 'git-branch',
  prDetails: 'git-pull-request',
  publish: 'repo-push',
  pull: 'cloud-download',
  push: 'cloud-upload',
  ready: 'eye',
  resolve: 'git-compare',
  review: 'diff',
  update: 'sync',
  viewPr: 'github'
}

function quickIcon(action: ShipQuickAction): string {
  if (action.kind !== 'run') {
    return QUICK_ICON[action.kind]
  }

  if (action.steps.includes('pr')) {
    return 'git-pull-request-create'
  }

  return action.steps[0] === 'push' ? 'cloud-upload' : 'git-commit'
}

interface ShipControlProps {
  cwd: null | string | undefined
  sessionId: null | string
  /** Icon-only primary button (narrow headers). */
  compact?: boolean
}

function resolveShipButtonDisplay(
  quick: ShipQuickAction,
  status: Parameters<typeof shipActionTone>[1],
  busy: string | undefined,
  success: { label: string } | undefined
) {
  if (busy) {
    return { icon: 'loading', label: busy, showingSuccess: false, tip: busy, tone: 'action' as const }
  }

  if (success) {
    return { icon: 'check', label: success.label, showingSuccess: true, tip: success.label, tone: 'ready' as const }
  }

  return {
    icon: quickIcon(quick),
    label: quick.label,
    showingSuccess: false,
    tip: 'hint' in quick && quick.hint ? quick.hint : quick.label,
    tone: shipActionTone(quick, status)
  }
}

function formatShipElapsed(seconds: number): string {
  if (seconds < 60) {
    return `${seconds}s`
  }

  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`
}

/** Ticks once per second only while a git action is running (T3's inline elapsed time). */
function useShipElapsed(startedAt: number | undefined): null | string {
  const [now, setNow] = useState(() => Date.now())

  useEffect(() => {
    if (startedAt === undefined) {
      return undefined
    }

    setNow(Date.now())
    const id = window.setInterval(() => setNow(Date.now()), 1_000)

    return () => window.clearInterval(id)
  }, [startedAt])

  if (startedAt === undefined) {
    return null
  }

  const seconds = Math.max(0, Math.floor((now - startedAt) / 1_000))

  return seconds >= 1 ? formatShipElapsed(seconds) : null
}

/** Commit / push / PR / merge for the chat's checkout, after T3's git actions: the primary button is
 *  always the obvious next step for the branch's state, the menu lists every action with the reason
 *  it can't run, and the PR chip opens the PR's checks and merge controls. Hidden off-repo. */
export function ShipControl({ compact = false, cwd, sessionId }: ShipControlProps) {
  const owner = useId()
  const folder = cwd?.trim() || ''
  const status = useStore(shipStatusFor(folder))
  const busy = useStore(shipBusyFor(folder))
  const busyStart = useStore(shipBusyStartFor(folder))
  const success = useStore(shipSuccessFor(folder))
  const elapsed = useShipElapsed(busy ? busyStart : undefined)
  const dialog = useStore($shipDialog)
  const nudge = useStore($shipPrCardNudge)

  useEffect(() => registerShipCwd(folder), [folder])

  // A finished turn asked for this folder's PR card: the first control showing it claims the ask.
  const hasPr = Boolean(status?.pr)

  useEffect(() => {
    if (nudge?.cwd !== folder || !hasPr || dialog) {
      return
    }

    $shipPrCardNudge.set(null)

    if (Date.now() - nudge.at < PR_CARD_NUDGE_TTL_MS) {
      openShipDialog({ cwd: folder, kind: 'prCard', owner, quiet: true, sessionId })
    }
  }, [dialog, folder, hasPr, nudge, owner, sessionId])

  if (!folder || !status) {
    return null
  }

  const ctx: ShipContext = { cwd: folder, sessionId }
  const open = (kind: ShipDialogKind, steps?: ShipStep[]) =>
    openShipDialog({ cwd: folder, kind, owner, sessionId, steps })
  const mine = dialog?.owner === owner ? dialog : null

  const runSteps = (steps: ShipStep[]) =>
    needsDefaultBranchConfirm(status, steps) ? open('guard', steps) : void runShipSteps(ctx, steps)

  const quick = resolveShipAction(status, Boolean(busy))
  const pr = status.pr
  const update = () => void shipUpdateBranch(ctx, { base: updateBase(status), branch: status.branch ?? '', pr })
  const fixChecks = () => pr && void shipFixChecks(ctx, pr)

  const QUICK: Record<ShipQuickAction['kind'], () => void> = {
    cleanup: () => void shipCleanUp(ctx),
    fixChecks,
    hint: () => undefined,
    merge: () => open('merge'),
    publish: () => open('publish'),
    pull: () => void shipPull(ctx),
    run: () => quick.kind === 'run' && runSteps(quick.steps),
    update,
    viewPr: () => open('prCard')
  }

  const MENU: Record<ShipMenuId, () => void> = {
    cancelAutoMerge: () => pr && void shipDisableAutoMerge(ctx, pr.number),
    cleanup: () => void shipCleanUp(ctx),
    commit: () => open('commit'),
    createPr: () => open('pr'),
    fixChecks,
    merge: () => open('merge'),
    newBranch: () => open('branch'),
    prDetails: () => open('prCard'),
    publish: () => open('publish'),
    pull: () => void shipPull(ctx),
    push: () => runSteps(['push']),
    ready: () => status.pr && void shipMarkReady(ctx, status.pr.number),
    resolve: () => pr && void shipResolveConflicts(ctx, pr),
    review: () => revealReview(folder),
    update,
    viewPr: () => status.pr && void window.hermesDesktop?.openExternal?.(status.pr.url)
  }

  const display = resolveShipButtonDisplay(quick, status, busy, success)

  const onPrimaryClick = () => {
    if (display.showingSuccess) {
      clearShipSuccess(folder)
    }

    QUICK[quick.kind]()
  }

  return (
    <div className="ship-control" data-slot="ship-control">
      {status.pr && (
        <ShipPrChip
          busy={Boolean(busy)}
          onFixChecks={fixChecks}
          onMerge={() => open('merge')}
          onOpenChange={next => (next ? open('prCard') : mine?.kind === 'prCard' && closeShipDialog())}
          onReady={() => status.pr && void shipMarkReady(ctx, status.pr.number)}
          onUpdate={update}
          open={mine?.kind === 'prCard'}
          pr={status.pr}
          quiet={Boolean(mine?.quiet)}
          sessionId={sessionId}
        />
      )}
      <div
        className="ship-split"
        data-busy={busy ? '' : undefined}
        data-success={display.showingSuccess ? '' : undefined}
        data-tone={display.tone}
      >
        <Tip label={display.tip} placement="toolbar">
          <span className="inline-flex">
            <Button
              aria-label={display.tip}
              data-ship-action={quick.kind}
              disabled={!display.showingSuccess && quick.kind === 'hint'}
              onClick={onPrimaryClick}
              onPointerDown={event => event.stopPropagation()}
              size="sm"
              type="button"
              variant="ghost"
            >
              <Codicon name={display.icon} spinning={Boolean(busy)} />
              {!compact && <span className="max-w-[12rem] truncate">{display.label}</span>}
              {!compact && elapsed && (
                <span className="ship-elapsed" data-slot="ship-elapsed">
                  {elapsed}
                </span>
              )}
            </Button>
          </span>
        </Tip>
        <ShipMenu items={shipMenuItems(status)} onSelect={id => MENU[id]()} />
      </div>
      {mine && mine.kind !== 'prCard' && <ShipDialogs request={mine} status={status} />}
    </div>
  )
}

/** The chat header's control: the focused chat's checkout. */
export function HeaderShipControl({ compact = false }: { compact?: boolean }) {
  const cloud = useCloudSession()

  if (cloud === undefined) {
    return null
  }

  return cloud ? (
    <CloudHeader compact={compact} key={cloud.sessionId} {...cloud} />
  ) : (
    <LocalHeaderShipControl compact={compact} />
  )
}

function LocalHeaderShipControl({ compact }: { compact: boolean }) {
  const cwd = useStore($focusedWorkspaceCwd)
  const sessionId = useStore($focusedStoredSessionId)
  useTurnEndPanels()

  return <ShipControl compact={compact} cwd={cwd} sessionId={sessionId} />
}

function ShipMenu({ items, onSelect }: { items: ShipMenuItem[]; onSelect: (id: ShipMenuId) => void }) {
  const last = items.length - 1

  return (
    <DropdownMenu>
      <Tip label={C.more} placement="toolbar">
        <DropdownMenuTrigger asChild>
          <Button
            aria-label={C.more}
            data-slot="ship-menu-trigger"
            onPointerDown={event => event.stopPropagation()}
            size="sm"
            type="button"
            variant="ghost"
          >
            <Codicon name="chevron-down" />
          </Button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="min-w-56" sideOffset={6}>
        {items.map((item, index) => (
          <div key={item.id}>
            {index === last && item.id === 'review' && <DropdownMenuSeparator />}
            <DropdownMenuItem
              data-ship-menu={item.id}
              disabled={Boolean(item.disabled)}
              onSelect={() => onSelect(item.id)}
            >
              <Codicon name={MENU_ICON[item.id]} />
              <span className="flex min-w-0 flex-col">
                <span>{item.label}</span>
                {item.disabled && <span className="ship-menu-reason">{item.disabled}</span>}
              </span>
            </DropdownMenuItem>
          </div>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface ShipPrChipProps {
  busy: boolean
  open: boolean
  pr: HermesShipPr
  /** Opened by the app: leave focus where the user is typing. */
  quiet: boolean
  onFixChecks: () => void
  onMerge: () => void
  onOpenChange: (open: boolean) => void
  onReady: () => void
  onUpdate: () => void
  sessionId: null | string
}

const keepFocus = (event: Event) => event.preventDefault()

function ShipPrChip({
  busy,
  onFixChecks,
  onMerge,
  onOpenChange,
  onReady,
  onUpdate,
  open,
  pr,
  quiet,
  sessionId
}: ShipPrChipProps) {
  const closeThen = (action: () => void) => () => {
    onOpenChange(false)
    action()
  }

  const stateKey = prStateKey(pr)

  return (
    <Popover onOpenChange={onOpenChange} open={open}>
      <Tip label={`#${pr.number} ${pr.title}`} placement="toolbar">
        <PopoverTrigger asChild>
          <button
            className="ship-pr-chip"
            data-pr-state={stateKey}
            data-slot="ship-pr-chip"
            onPointerDown={event => event.stopPropagation()}
            type="button"
          >
            <Codicon name={stateKey === 'merged' ? 'git-merge' : 'git-pull-request'} />
            <span>#{pr.number}</span>
            {pr.state === 'open' && <ChecksDot state={pr.checks.state} />}
          </button>
        </PopoverTrigger>
      </Tip>
      <PopoverContent
        align="end"
        className="w-auto"
        onCloseAutoFocus={quiet ? keepFocus : undefined}
        onOpenAutoFocus={quiet ? keepFocus : undefined}
        sideOffset={8}
      >
        <ShipPrCard
          busy={busy}
          onFixChecks={closeThen(onFixChecks)}
          onMerge={closeThen(onMerge)}
          onReady={onReady}
          onUpdate={closeThen(onUpdate)}
          pr={pr}
          watch={<PrWatchToggle pr={pr} sessionId={sessionId} />}
        />
      </PopoverContent>
    </Popover>
  )
}
