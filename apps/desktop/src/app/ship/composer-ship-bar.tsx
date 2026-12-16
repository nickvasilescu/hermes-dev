import './composer-ship-bar.css'

import { useStore } from '@nanostores/react'
import { type ReactNode, useEffect, useId } from 'react'

import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import type { HermesShipPr, HermesShipStatus } from '@/global'
import { inboxPrHint } from '@/lib/inbox-pr-hint'
import {
  needsDefaultBranchConfirm,
  resolveShipAction,
  type ShipActionTone,
  shipActionTone,
  type ShipQuickAction,
  type ShipStep,
  updateBase
} from '@/lib/ship-action'
import { SHIP_COPY as C } from '@/lib/ship-copy'
import { useSessionWorkspace } from '@/store/cloud-workspace'
import { repoStatusForCwd } from '@/store/coding-status'
import { revealReview } from '@/store/review'
import {
  $shipDialog,
  clearShipSuccess,
  openShipDialog,
  registerShipCwd,
  shipBusyFor,
  type ShipDialogKind,
  shipStatusFor,
  shipSuccessFor
} from '@/store/ship'
import { $showComposerShipBar, composerShipBarVisible } from '@/store/ship-composer-bar'

import { ShipDialogs } from './ship-dialogs'
import {
  runShipSteps,
  shipCleanUp,
  type ShipContext,
  shipFixChecks,
  shipMarkReady,
  shipPull,
  shipUpdateBranch
} from './ship-flows'
import { prStateKey } from './ship-pr-card'

interface BarCta {
  icon: string
  label: string
  onClick: () => void
  tip: string
  tone: ShipActionTone
}

function buildPrHint(pr: HermesShipPr, behindBase: number) {
  return inboxPrHint(
    {
      branch: pr.headBranch,
      checks: pr.checks.state,
      draft: pr.draft,
      number: pr.number,
      state: pr.state,
      title: pr.title,
      url: pr.url
    },
    pr,
    behindBase
  )
}

function resolveBarCta(
  status: HermesShipStatus,
  quick: ShipQuickAction,
  handlers: {
    cleanUp: () => void
    fixChecks: () => void
    markReady: () => void
    openDialog: (kind: ShipDialogKind, steps?: ShipStep[]) => void
    pull: () => void
    runSteps: (steps: ShipStep[]) => void
    update: () => void
  }
): null | BarCta {
  if (quick.kind === 'run') {
    return {
      icon: quick.steps.includes('pr')
        ? 'git-pull-request-create'
        : quick.steps[0] === 'push'
          ? 'cloud-upload'
          : 'git-commit',
      label: quick.label,
      onClick: () => handlers.runSteps(quick.steps),
      tip: quick.label,
      tone: 'action'
    }
  }

  if (quick.kind === 'merge') {
    return {
      icon: 'git-merge',
      label: quick.label,
      onClick: () => handlers.openDialog('merge'),
      tip: quick.label,
      tone: 'ready'
    }
  }

  if (quick.kind === 'update') {
    return {
      icon: 'sync',
      label: quick.label,
      onClick: handlers.update,
      tip: quick.hint ?? quick.label,
      tone: shipActionTone(quick, status)
    }
  }

  if (quick.kind === 'fixChecks') {
    return {
      icon: 'tools',
      label: quick.label,
      onClick: handlers.fixChecks,
      tip: quick.hint ?? quick.label,
      tone: 'destructive'
    }
  }

  if (quick.kind === 'cleanup') {
    return {
      icon: 'check-all',
      label: quick.label,
      onClick: handlers.cleanUp,
      tip: quick.hint ?? quick.label,
      tone: 'action'
    }
  }

  if (quick.kind === 'pull') {
    return {
      icon: 'cloud-download',
      label: quick.label,
      onClick: handlers.pull,
      tip: quick.label,
      tone: 'action'
    }
  }

  if (quick.kind === 'viewPr' && status.pr?.state === 'open' && status.pr.draft) {
    return {
      icon: 'eye',
      label: C.menuReady,
      onClick: handlers.markReady,
      tip: C.menuReady,
      tone: 'action'
    }
  }

  return null
}

function ComposerShipChanges({
  added,
  changed,
  cwd,
  removed,
  target
}: {
  added: number
  changed: number
  cwd: string
  removed: number
  target: string
}) {
  if (changed <= 0) {
    return null
  }

  const showTally = added > 0 || removed > 0
  const fileLabel = `${changed} ${changed === 1 ? 'file' : 'files'}`

  return (
    <Tip label={C.menuReview}>
      <button
        className="composer-ship-segment shrink-0"
        data-slot="composer-ship-changes"
        onClick={() => revealReview(cwd, target)}
        type="button"
      >
        <Codicon name="diff" size="0.8rem" />
        <span>{fileLabel}</span>
        {showTally && (
          <span className="composer-ship-tally">
            <span className="composer-ship-tally-add">+{added}</span>
            <span className="composer-ship-tally-remove">−{removed}</span>
          </span>
        )}
      </button>
    </Tip>
  )
}

function ComposerShipPr({ behindBase, pr }: { behindBase: number; pr: HermesShipPr | null }) {
  if (!pr) {
    return null
  }

  const hint = buildPrHint(pr, behindBase)
  const stepText = pr.autoMerge && pr.state === 'open' ? 'auto-merge on' : hint.label

  return (
    <Tip label={`#${pr.number} ${pr.title}`}>
      <button
        className="composer-ship-segment min-w-0"
        data-slot="composer-ship-pr"
        onClick={() => void window.hermesDesktop?.openExternal?.(pr.url)}
        type="button"
      >
        <Codicon
          className="composer-ship-pr-icon shrink-0"
          data-pr-state={prStateKey(pr)}
          name={pr.state === 'merged' ? 'git-merge' : 'git-pull-request'}
          size="0.8rem"
        />
        <span className="shrink-0 tabular-nums text-(--ui-text-primary)">#{pr.number}</span>
        <span aria-hidden className="text-(--ui-text-quaternary)">
          ·
        </span>
        <span className="composer-ship-step truncate" data-hint={hint.id} data-tone={hint.tone}>
          {stepText}
        </span>
      </button>
    </Tip>
  )
}

function ComposerShipAction({
  busy,
  cta,
  cwd,
  success
}: {
  busy: string | undefined
  cta: null | BarCta
  cwd: string
  success: { label: string } | undefined
}) {
  if (busy) {
    return (
      <span className="composer-ship-cta" data-busy="" data-tone="action">
        <Codicon name="loading" size="0.75rem" spinning />
        <span className="truncate">{busy}</span>
      </span>
    )
  }

  if (success) {
    return (
      <button
        className="composer-ship-cta"
        data-success=""
        data-tone="ready"
        onClick={() => clearShipSuccess(cwd)}
        type="button"
      >
        <Codicon name="check" size="0.75rem" />
        <span className="truncate">{success.label}</span>
      </button>
    )
  }

  if (!cta) {
    return null
  }

  return (
    <Tip label={cta.tip}>
      <button
        className="composer-ship-cta"
        data-slot="composer-ship-cta"
        data-tone={cta.tone}
        onClick={cta.onClick}
        type="button"
      >
        <Codicon name={cta.icon} size="0.75rem" />
        <span className="truncate">{cta.label}</span>
      </button>
    </Tip>
  )
}

/** Compact bb-style git/PR bar docked right above the composer: shows changed-file diff tally,
 *  PR next-step hint and a 1-click primary action. Renders nothing when the checkout is clean. */
export function ComposerShipBar({ cwd, sessionId, tile }: { cwd: string; sessionId: null | string; tile?: boolean }) {
  const owner = useId()
  const status = useStore(shipStatusFor(cwd))
  const repo = useStore(repoStatusForCwd(cwd))
  const busy = useStore(shipBusyFor(cwd))
  const success = useStore(shipSuccessFor(cwd))
  const dialog = useStore($shipDialog)

  useEffect(() => registerShipCwd(cwd), [cwd])

  if (!composerShipBarVisible(status) || !status) {
    return null
  }

  const ctx: ShipContext = { cwd, sessionId }
  const openDialog = (kind: ShipDialogKind, steps?: ShipStep[]) =>
    openShipDialog({ cwd, kind, owner, sessionId, steps })
  const mine = dialog?.owner === owner ? dialog : null
  const pr = status.pr
  const quick = resolveShipAction(status, Boolean(busy))

  const cta = resolveBarCta(status, quick, {
    cleanUp: () => void shipCleanUp(ctx),
    fixChecks: () => pr && void shipFixChecks(ctx, pr),
    markReady: () => pr && void shipMarkReady(ctx, pr.number),
    openDialog,
    pull: () => void shipPull(ctx),
    runSteps: steps =>
      needsDefaultBranchConfirm(status, steps) ? openDialog('guard', steps) : void runShipSteps(ctx, steps),
    update: () => void shipUpdateBranch(ctx, { base: updateBase(status), branch: status.branch ?? '', pr })
  })

  return (
    <div className="composer-ship-bar" data-slot="composer-ship-bar">
      <ComposerShipChanges
        added={repo?.added ?? 0}
        changed={status.changed}
        cwd={cwd}
        removed={repo?.removed ?? 0}
        target={tile && sessionId ? `tile:${sessionId}` : 'main'}
      />
      <ComposerShipPr behindBase={status.behindBase} pr={pr} />
      <ComposerShipAction busy={busy} cta={cta} cwd={cwd} success={success} />
      {mine && mine.kind !== 'prCard' && <ShipDialogs request={mine} status={status} />}
    </div>
  )
}

/** Returns 0 or 1 section for ComposerStatusStack so adding the bar adds zero branches there. */
export function useComposerShipSection(
  cwd: null | string | undefined,
  storedId: null | string,
  runtimeId: null | string,
  kind: 'primary' | 'tile'
): { key: string; node: ReactNode }[] {
  const enabled = useStore($showComposerShipBar)
  const workspace = useSessionWorkspace(runtimeId, storedId, kind === 'tile')
  const folder = workspace === null ? cwd?.trim() : undefined
  const status = useStore(shipStatusFor(folder))

  if (!enabled || !folder || !composerShipBarVisible(status)) {
    return []
  }

  return [{ key: 'ship-bar', node: <ComposerShipBar cwd={folder} sessionId={storedId} tile={kind === 'tile'} /> }]
}
