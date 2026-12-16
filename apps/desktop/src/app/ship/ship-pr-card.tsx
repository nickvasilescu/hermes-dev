import './ship-control.css'

import type { ReactNode } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import type { HermesPrCheck, HermesShipPr } from '@/global'
import { mergeBlocker, mergeHardBlocker } from '@/lib/ship-action'
import { SHIP_COPY as C } from '@/lib/ship-copy'

const CHECK_ICON: Record<HermesPrCheck['state'], { className: string; name: string }> = {
  failure: { className: 'text-(--ui-red)', name: 'error' },
  pending: { className: 'text-(--ui-yellow)', name: 'circle-large-outline' },
  skipped: { className: 'text-(--ui-text-quaternary)', name: 'circle-slash' },
  success: { className: 'text-(--ui-green)', name: 'pass' }
}

// Failing first, then running, so what needs you sits on top.
const CHECK_ORDER: Record<HermesPrCheck['state'], number> = { failure: 0, pending: 1, success: 2, skipped: 3 }

export function prStateKey(pr: Pick<HermesShipPr, 'draft' | 'state'>): keyof typeof C.state {
  return pr.state === 'open' && pr.draft ? 'draft' : pr.state
}

export function ChecksDot({ state }: { state?: string }) {
  return <span aria-hidden className="ship-checks-dot" data-checks={state ?? 'none'} />
}

interface ShipPrCardProps {
  pr: HermesShipPr
  busy: boolean
  onFixChecks: () => void
  onMerge: () => void
  onReady: () => void
  onUpdate: () => void
  /** The watch toggle (pr-watch-toggle.tsx), beside the card's actions. */
  watch?: ReactNode
}

/** The branch's PR at a glance: state, review, conflicts, CI per check, and the next action. */
export function ShipPrCard({ busy, onFixChecks, onMerge, onReady, onUpdate, pr, watch }: ShipPrCardProps) {
  const blocker = pr.state === 'open' ? mergeBlocker(pr) : null
  const checks = [...pr.checks.items].sort((a, b) => CHECK_ORDER[a.state] - CHECK_ORDER[b.state])

  return (
    <div className="ship-pr-card" data-slot="ship-pr-card">
      <div className="flex min-w-0 flex-col gap-1">
        <div className="ship-pr-card-row">
          <span className="font-medium text-(--ui-text-primary)">#{pr.number}</span>
          <span>{C.state[prStateKey(pr)]}</span>
          <span className="text-(--ui-text-tertiary)">
            {pr.headBranch} → {pr.baseBranch}
          </span>
        </div>
        <button
          className="text-left text-sm font-medium text-(--ui-text-primary) hover:underline"
          onClick={() => void window.hermesDesktop?.openExternal?.(pr.url)}
          type="button"
        >
          {pr.title}
        </button>
        <div className="ship-pr-card-row">
          <span className="text-(--ui-green)">+{pr.additions}</span>
          <span className="text-(--ui-red)">−{pr.deletions}</span>
          <span>{C.files(pr.changedFiles)}</span>
          <span>·</span>
          <span>{C.review[pr.reviewDecision]}</span>
          {pr.state === 'open' && (
            <>
              <span>·</span>
              <span className={pr.mergeable === 'conflicting' ? 'text-(--ui-red)' : undefined}>
                {C.mergeable[pr.mergeable]}
              </span>
            </>
          )}
        </div>
      </div>

      <div className="flex flex-col gap-1.5">
        <div className="ship-pr-card-row">
          <ChecksDot state={pr.checks.state} />
          <span className="font-medium text-(--ui-text-primary)">{C.checks}</span>
          <span>{C.checksSummary(pr.checks.passed, pr.checks.failed, pr.checks.pending)}</span>
        </div>
        {checks.length > 0 && (
          <div className="ship-pr-card-checks">
            {checks.map((check, index) => (
              <div className="ship-pr-card-check" key={`${check.name}-${index}`}>
                <Codicon className={CHECK_ICON[check.state].className} name={CHECK_ICON[check.state].name} />
                {check.url ? (
                  <a
                    href={check.url}
                    onClick={event => {
                      event.preventDefault()
                      void window.hermesDesktop?.openExternal?.(check.url)
                    }}
                  >
                    {check.name}
                  </a>
                ) : (
                  <span className="truncate">{check.name}</span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {blocker && <div className="text-xs text-(--ui-text-tertiary)">{blocker}</div>}
      {pr.state === 'open' && pr.autoMerge && (
        <div className="text-xs text-(--ui-text-tertiary)">{C.hintAutoMerge}</div>
      )}

      <div className="flex items-center justify-end gap-2">
        {watch}
        <Button onClick={() => void window.hermesDesktop?.openExternal?.(pr.url)} size="sm" variant="outline">
          <Codicon name="github" />
          {C.menuViewPr}
        </Button>
        <PrRepairButton busy={busy} onFixChecks={onFixChecks} onUpdate={onUpdate} pr={pr} />
        {pr.state === 'open' && pr.draft && (
          <Button disabled={busy} onClick={onReady} size="sm" variant="secondary">
            {C.menuReady}
          </Button>
        )}
        {pr.state === 'open' && !pr.draft && (
          <Button disabled={busy || Boolean(mergeHardBlocker(pr))} onClick={onMerge} size="sm">
            <Codicon name="git-merge" />
            {C.menuMerge}
          </Button>
        )}
      </div>
    </div>
  )
}

/** The card's repair step while one applies: a conflicting PR updates its branch, a failing one
 *  hands its checks to Hermes. */
function PrRepairButton({
  busy,
  onFixChecks,
  onUpdate,
  pr
}: Pick<ShipPrCardProps, 'busy' | 'onFixChecks' | 'onUpdate' | 'pr'>) {
  if (pr.state !== 'open') {
    return null
  }

  if (pr.mergeable === 'conflicting') {
    return (
      <Button data-slot="ship-pr-update" disabled={busy} onClick={onUpdate} size="sm" variant="secondary">
        <Codicon name="sync" />
        {C.updateBranch}
      </Button>
    )
  }

  return pr.checks.state === 'failure' ? (
    <Button data-slot="ship-pr-fix-checks" disabled={busy} onClick={onFixChecks} size="sm" variant="secondary">
      <Codicon name="tools" />
      {C.fixChecks}
    </Button>
  ) : null
}
