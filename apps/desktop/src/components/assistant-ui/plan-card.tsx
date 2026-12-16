'use client'

import './plan-card.css'

import { useAuiState } from '@assistant-ui/react'
import { useStore } from '@nanostores/react'
import { type ReactNode, useState } from 'react'

import { requestComposerFocus, requestComposerInsert, requestComposerSubmit } from '@/app/chat/composer/focus'
import { useComposerScope } from '@/app/chat/composer/scope'
import { useSessionView } from '@/app/chat/session-view'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import {
  collapsedPlanPreview,
  extractPlanTitle,
  planFilename,
  shouldCollapsePlan,
  stripPlanLeadingTitle
} from '@/lib/plan-card'
import { notify, notifyError } from '@/store/notifications'

const IMPLEMENT_PROMPT = 'Go ahead and implement this plan.'
const REVISE_PREFIX = 'Revise the plan: '

function downloadPlanInBrowser(filename: string, content: string): void {
  const blob = new Blob([content], { type: 'text/markdown;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  URL.revokeObjectURL(url)
}

async function savePlanToDisk(markdown: string, cwd: null | string): Promise<void> {
  const filename = planFilename(markdown)
  const saveDialog = window.hermesDesktop?.saveTextFileAs

  if (!saveDialog) {
    downloadPlanInBrowser(filename, markdown)

    return
  }

  const defaultPath = cwd ? `${cwd.replace(/\/+$/, '')}/${filename}` : filename
  const result = await saveDialog({
    content: markdown,
    defaultPath,
    filters: [{ extensions: ['md'], name: 'Markdown' }],
    title: 'Save plan'
  })

  if (result.saved) {
    notify({ kind: 'success', message: result.path ?? filename, title: 'Plan saved' })
  }
}

function usePlanActions(markdown: string) {
  const [copied, setCopied] = useState(false)
  const [implemented, setImplemented] = useState(false)
  const composerScope = useComposerScope()
  const view = useSessionView()
  const cwd = useStore(view.$cwd)

  const copyPlan = () => {
    void navigator.clipboard?.writeText(markdown).then(
      () => {
        setCopied(true)
        window.setTimeout(() => setCopied(false), 1_800)
      },
      err => notifyError(err, 'Could not copy plan')
    )
  }

  const savePlan = () => {
    void savePlanToDisk(markdown, cwd).catch(err => notifyError(err, 'Could not save plan'))
  }

  const downloadPlan = () => {
    downloadPlanInBrowser(planFilename(markdown), markdown)
  }

  const implementPlan = () => {
    if (implemented) {
      return
    }

    if (requestComposerSubmit(IMPLEMENT_PROMPT, { target: composerScope.target })) {
      setImplemented(true)
    }
  }

  const revisePlan = () => {
    requestComposerInsert(REVISE_PREFIX, { mode: 'prefix', target: composerScope.target })
    requestComposerFocus(composerScope.target)
  }

  return { copied, copyPlan, downloadPlan, implementPlan, implemented, revisePlan, savePlan }
}

/** True only when the enclosing assistant message is the latest settled message in the thread. */
function useMessageActionable(streaming: boolean): boolean {
  return useAuiState(s => {
    if (streaming || s.thread.isRunning) {
      return false
    }

    const last = s.thread.messages[s.thread.messages.length - 1]

    return last?.id === s.message.id && s.message.status?.type !== 'running'
  })
}

function PlanOverflowMenu({
  copied,
  onCopy,
  onDownload,
  onSave
}: {
  copied: boolean
  onCopy: () => void
  onDownload: () => void
  onSave: () => void
}) {
  const canNativeSave = Boolean(window.hermesDesktop?.saveTextFileAs)

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button aria-label="Plan actions" size="icon-xs" type="button" variant="ghost">
          <Codicon name="ellipsis" size="0.875rem" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <DropdownMenuItem onSelect={onCopy}>
          <Codicon name={copied ? 'check' : 'copy'} size="0.8rem" />
          {copied ? 'Copied!' : 'Copy markdown'}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={onDownload}>
          <Codicon name="desktop-download" size="0.8rem" />
          Download .md
        </DropdownMenuItem>
        {canNativeSave && (
          <DropdownMenuItem onSelect={onSave}>
            <Codicon name="save" size="0.8rem" />
            Save to workspace…
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/**
 * First-class Plan Card rendered for ```` ```plan ```` blocks (after T3's ProposedPlanCard +
 * bb's PlanReviewRequestBanner): badge, title, overflow menu (copy/download/save), collapse past
 * 20 lines with fade, and Implement / Revise buttons while the plan is the latest turn.
 */
export function PlanCard({
  actionableOverride,
  markdown,
  renderBody,
  streaming = false
}: {
  /** Test seam when rendered outside an assistant-ui message runtime. */
  actionableOverride?: boolean
  markdown: string
  renderBody: (text: string) => ReactNode
  streaming?: boolean
}) {
  const [expanded, setExpanded] = useState(false)
  const actions = usePlanActions(markdown)
  const title = extractPlanTitle(markdown)
  const canCollapse = !streaming && shouldCollapsePlan(markdown)
  const collapsed = canCollapse && !expanded
  const bodyMarkdown = collapsed ? collapsedPlanPreview(markdown) : stripPlanLeadingTitle(markdown)

  return (
    <section className="plan-card" data-slot="aui_plan-card">
      <div className="plan-card-header">
        <div className="flex min-w-0 items-center gap-2">
          <span className="plan-card-badge">
            <Codicon name="checklist" size="0.72rem" />
            Plan
          </span>
          <h3 className="truncate text-sm font-medium text-(--ui-text-primary)">{title}</h3>
        </div>
        <PlanOverflowMenu
          copied={actions.copied}
          onCopy={actions.copyPlan}
          onDownload={actions.downloadPlan}
          onSave={actions.savePlan}
        />
      </div>

      <div className="plan-card-body" data-collapsed={collapsed ? 'true' : undefined}>
        {renderBody(bodyMarkdown)}
        {collapsed && <div aria-hidden className="plan-card-fade" />}
      </div>

      {canCollapse && (
        <div className="flex justify-center">
          <Button
            data-slot="aui_plan-toggle"
            onClick={() => setExpanded(value => !value)}
            size="xs"
            type="button"
            variant="outline"
          >
            {expanded ? 'Collapse plan' : 'Expand plan'}
          </Button>
        </div>
      )}

      {actionableOverride !== undefined ? (
        actionableOverride ? (
          <PlanCardFooter
            implemented={actions.implemented}
            onImplement={actions.implementPlan}
            onRevise={actions.revisePlan}
          />
        ) : null
      ) : (
        <LivePlanCardFooter
          implemented={actions.implemented}
          onImplement={actions.implementPlan}
          onRevise={actions.revisePlan}
          streaming={streaming}
        />
      )}
    </section>
  )
}

function LivePlanCardFooter({
  implemented,
  onImplement,
  onRevise,
  streaming
}: {
  implemented: boolean
  onImplement: () => void
  onRevise: () => void
  streaming: boolean
}) {
  const actionable = useMessageActionable(streaming)

  if (!actionable) {
    return null
  }

  return <PlanCardFooter implemented={implemented} onImplement={onImplement} onRevise={onRevise} />
}

function PlanCardFooter({
  implemented,
  onImplement,
  onRevise
}: {
  implemented: boolean
  onImplement: () => void
  onRevise: () => void
}) {
  return (
    <div className="plan-card-footer" data-slot="aui_plan-actions">
      <span className="text-xs text-(--ui-text-tertiary)">Ready to proceed?</span>
      <div className="flex items-center gap-1.5">
        <Button onClick={onRevise} size="sm" type="button" variant="outline">
          Revise…
        </Button>
        <Button disabled={implemented} onClick={onImplement} size="sm" type="button">
          <Codicon name={implemented ? 'check' : 'play'} size="0.8rem" />
          {implemented ? 'Implementing…' : 'Implement plan'}
        </Button>
      </div>
    </div>
  )
}

/**
 * Compact action bar appended below a settled assistant message that naturally wrote a structured
 * markdown plan (without an explicit ```` ```plan ```` fence): gives one-click Save, Revise and
 * Implement actions with zero streaming layout shift.
 */
export function DetectedPlanBar({ markdown }: { markdown: string }) {
  const actions = usePlanActions(markdown)
  const title = extractPlanTitle(markdown)

  return (
    <div className="plan-action-bar" data-slot="aui_detected-plan-bar">
      <div className="flex min-w-0 items-center gap-2">
        <span className="plan-card-badge">
          <Codicon name="checklist" size="0.72rem" />
          Plan
        </span>
        <span className="truncate text-xs font-medium text-(--ui-text-primary)">{title}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button onClick={actions.savePlan} size="xs" type="button" variant="ghost">
          <Codicon name="save" size="0.75rem" />
          Save .md
        </Button>
        <Button onClick={actions.revisePlan} size="xs" type="button" variant="outline">
          Revise…
        </Button>
        <Button disabled={actions.implemented} onClick={actions.implementPlan} size="xs" type="button">
          <Codicon name={actions.implemented ? 'check' : 'play'} size="0.75rem" />
          {actions.implemented ? 'Implementing…' : 'Implement plan'}
        </Button>
      </div>
    </div>
  )
}
