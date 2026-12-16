import './pending-interactions.css'

import { useStore } from '@nanostores/react'
import { type ReactNode, useMemo } from 'react'

import { findSessionApprovalStack } from '@/app/chat/approval-stack-target'
import { useClarifyDock } from '@/components/assistant-ui/clarify/dock'
import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { type ClarifyRequest, sessionClarifyRequest, skipClarify } from '@/store/clarify'
import {
  accessTarget,
  type ApprovalRequest,
  isCommandApproval,
  networkTarget,
  networkTargetName,
  sessionApprovalRequests
} from '@/store/prompts'
import { $deviceConsents } from '@/store/user-device'

function scrollToSelector(selector: string, focusSelector?: string): void {
  if (typeof globalThis.document === 'undefined') {
    return
  }

  const target = globalThis.document.querySelector<HTMLElement>(selector)

  if (!target) {
    return
  }

  if (typeof target.scrollIntoView === 'function') {
    target.scrollIntoView({ behavior: 'smooth', block: 'center' })
  }

  const focusable = focusSelector ? target.querySelector<HTMLElement>(focusSelector) : target
  focusable?.focus?.({ preventScroll: true })
}

export function approvalSummaryText(request: ApprovalRequest): string {
  if (isCommandApproval(request)) {
    const cmd = request.command.trim()

    return cmd || request.description.trim() || 'Command approval'
  }

  const net = networkTarget(request)

  if (net) {
    return networkTargetName(net)
  }

  const folder = accessTarget(request)

  if (folder) {
    return folder.path
  }

  return request.description.trim() || 'Permission request'
}

function PendingClarifyDockRow({ request }: { request: ClarifyRequest }) {
  const count = request.questions.length
  const firstQuestion = request.questions[0]?.question ?? ''

  return (
    <div className="pending-dock-row" data-slot="pending-clarify-dock" data-tone="clarify" role="status">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <span aria-hidden className="pending-dock-dot" />
        <span className="pending-dock-title">{count > 1 ? `${count} questions waiting` : 'Awaiting your answer'}</span>
        {firstQuestion && <span className="pending-dock-summary">{firstQuestion}</span>}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button onClick={() => skipClarify(request)} size="xs" type="button" variant="ghost">
          Skip
        </Button>
        <Button
          onClick={() => scrollToSelector('[data-slot="clarify-inline"]', 'button[data-choice], textarea')}
          size="xs"
          type="button"
          variant="outline"
        >
          <Codicon name="arrow-up" size="0.72rem" />
          Answer
        </Button>
      </div>
    </div>
  )
}

function PendingApprovalDockRow({
  sessionId,
  summary,
  count
}: {
  sessionId: string | null
  summary: string
  count: number
}) {
  const label = count > 1 ? `Approval needed (1/${count})` : 'Approval needed'
  const review = () => {
    const stack = findSessionApprovalStack(sessionId)
    stack?.scrollIntoView?.({ block: 'nearest' })
    stack?.focus({ preventScroll: true })
  }

  return (
    <div className="pending-dock-row" data-slot="pending-approval-dock" data-tone="approval" role="status">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Codicon className="shrink-0 text-(--ui-yellow)" name="warning" size="0.8rem" />
        <span className="pending-dock-title">{label}</span>
        <span className="pending-dock-summary font-mono text-[0.7rem]">{summary}</span>
      </div>
      <div className="flex shrink-0 items-center gap-1">
        <Button onClick={review} size="xs" type="button" variant="outline">
          <Codicon name="shield" size="0.72rem" />
          Review
        </Button>
      </div>
    </div>
  )
}

/**
 * Unified docked sections anchored above the composer whenever the session is waiting on a
 * clarify answer or approval decision (after bb's ThreadPendingInteractionBanner + T3).
 */
export function usePendingInteractionSections(sessionId: null | string): { key: string; node: ReactNode }[] {
  const clarify = useStore(useMemo(() => sessionClarifyRequest(sessionId), [sessionId]))
  const approvals = useStore(useMemo(() => sessionApprovalRequests(sessionId), [sessionId]))

  const sections: { key: string; node: ReactNode }[] = []

  const devices = useStore($deviceConsents).filter(card => card.sessionId === sessionId)
  const count = approvals.length + devices.length
  if (count > 0) {
    const summary = approvals.length ? approvalSummaryText(approvals[0]) : devices[0].summary
    sections.push({
      key: 'pending-approval',
      node: <PendingApprovalDockRow count={count} sessionId={sessionId} summary={summary} />
    })
  }

  const docked = useClarifyDock(sessionId)
  if (!docked && clarify && clarify.questions.length > 0) {
    sections.push({
      key: 'pending-clarify',
      node: <PendingClarifyDockRow request={clarify} />
    })
  }

  return sections
}
