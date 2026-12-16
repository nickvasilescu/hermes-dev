import { useStore } from '@nanostores/react'
import { useNavigate } from 'react-router'

import { useComposerScope, useComposerSession } from '@/app/chat/composer/scope'
import { openSession } from '@/app/open-session'
import { Button } from '@/components/ui/button'
import { type PortalGlyphState, PortalStatusGlyph } from '@/components/ui/portal-status-glyph'
import { HOVERABLE_TIP_DELAY_MS, Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $activeConnectionId } from '@/store/connections'
import { $activeGatewayProfile } from '@/store/profile'
import { requestSessionResume } from '@/store/session'
import { $sessionDotStateById } from '@/store/session-dot-state'
import { canOpenSessionOwner } from '@/store/session-owner-open'
import { $botChatSessionIds } from '@/store/session-states'
import { $workThreads, type WorkThread } from '@/store/work-threads'

import { Computer } from './computer'

function WorkLink({ thread, connectionId }: { thread: WorkThread; connectionId: string }) {
  const navigate = useNavigate()
  const { t } = useI18n()
  const dot = useStoreSelector($sessionDotStateById, states => states[thread.session_id])
  const labels: Record<string, [PortalGlyphState, string]> = {
    link: ['idle', ''],
    review: ['needs-input', thread.summary?.trim() ? t.sidebar.row.statusNeedsYou : 'Review'],
    unknown: ['interrupted', 'Interrupted'],
    blocked: [
      'needs-input',
      thread.summary?.trim() || dot === 'needs-input' ? t.sidebar.row.statusNeedsYou : 'Blocked'
    ],
    completed: ['done', t.common.done],
    failed: ['failed', t.common.failed],
    queued: ['working', t.agents.queued],
    stopped: ['idle', t.composer.stopAnnouncement]
  }
  const state =
    dot === 'interrupted'
      ? 'unknown'
      : (dot === 'working' || dot === 'stalled') && thread.state !== 'queued'
        ? 'running'
        : thread.state
  const [glyph, status] = labels[dot === 'needs-input' ? 'blocked' : state] ?? ['working', t.sidebar.row.statusWorking]
  const open = () => {
    const ownerRoute = { connectionId, profile: thread.profile, targetProfile: thread.profile }
    if (canOpenSessionOwner(thread.session_id, ownerRoute)) {
      requestSessionResume(thread.session_id, ownerRoute)
      openSession(thread.session_id, navigate, 'in-place', { ownerRoute, workspaceMode: 'sessions' })
    }
  }
  const title = thread.title || t.sidebar.row.untitledPlaceholder
  const summary = state === thread.state ? thread.summary : undefined
  return (
    <Tip delayDuration={HOVERABLE_TIP_DELAY_MS} hoverable label={summary ? `${title} — ${summary}` : title}>
      <Button
        className="grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] gap-x-2 gap-y-0 text-start text-xs"
        onClick={open}
        size="xs"
        type="button"
        variant="ghost"
      >
        <span className="flex size-3 items-center justify-center">
          <PortalStatusGlyph state={glyph} />
        </span>
        <span className="truncate text-(--ui-text-primary)">{title}</span>
        <span>{status}</span>
        {summary && <span className="col-span-2 col-start-2 truncate font-normal">{summary}</span>}
      </Button>
    </Tip>
  )
}

export function WorkThreadLinks() {
  const { storedSessionId } = useComposerSession()
  const scope = useComposerScope()
  const profile = useStore($activeGatewayProfile)
  const connection = useStore($activeConnectionId)
  const botIds = useStore($botChatSessionIds)
  const connectionId = scope.connectionId ?? connection
  const target = scope.profile ?? profile
  return (
    <>
      {storedSessionId && botIds.has(storedSessionId) && connectionId && target && (
        <Computer owner={{ connectionId, profile: target, id: storedSessionId }} />
      )}
      <Links />
    </>
  )
}

function Links() {
  const { storedSessionId } = useComposerSession()
  const { profile, connectionId } = useComposerScope()
  const botIds = useStore($botChatSessionIds)
  const snapshot = useStore($workThreads)
  const blocked = useStoreSelector(
    $sessionDotStateById,
    states => storedSessionId && states[storedSessionId] === 'needs-input'
  )
  if (
    blocked &&
    snapshot &&
    snapshot.connectionId === connectionId &&
    storedSessionId &&
    snapshot.blocked.includes(storedSessionId)
  ) {
    const thread = snapshot.threads.find(item => item.session_id === storedSessionId && item.profile === profile)
    if (thread?.summary) {
      return (
        <p className="max-h-24 overflow-y-auto p-2 text-sm break-words" role="status">
          {thread.summary}
        </p>
      )
    }
  }
  if (
    !storedSessionId ||
    !snapshot?.parentIds.includes(storedSessionId) ||
    !botIds.has(storedSessionId) ||
    (connectionId && connectionId !== snapshot.connectionId) ||
    (profile && profile !== 'default')
  ) {
    return null
  }
  return (
    <div className="flex max-h-24 min-w-0 shrink-0 flex-col gap-1 overflow-y-auto p-1" data-slot="work-thread-links">
      {snapshot.threads.map(thread => (
        <WorkLink connectionId={snapshot.connectionId} key={thread.session_id} thread={thread} />
      ))}
    </div>
  )
}
