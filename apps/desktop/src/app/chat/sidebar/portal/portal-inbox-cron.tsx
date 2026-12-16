import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import type { ReactNode } from 'react'

import { openCronRun } from '@/app/cron/open-cron-run'
import { inboxRun } from '@/app/inbox'
import { AgentMark } from '@/components/ui/agent-mark'
import { Button } from '@/components/ui/button'
import { Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { translateNow } from '@/i18n'
import { Check, Clock } from '@/lib/icons'
import { $activeConnectionId } from '@/store/connections'
import { $inboxItems, type InboxItem, markInboxItemRead } from '@/store/inbox'
import { notifyError } from '@/store/notifications'
import { $activeGatewayProfile, defaultAgentDisplayName } from '@/store/profile'
import { $focusedStoredSessionId } from '@/store/session-focus'

import type { SessionTriageControls } from '../session-row-triage'
import { sessionRowKey } from '../simplified-session-identity'

import type { InboxCardDrag } from './portal-inbox-order'
import { useRevealWhenSelected } from './portal-reveal'

/**
 * Scheduled-job (cron) results as Inbox cards, so they land with the chats instead of on a page of
 * their own. The gateway's `inbox.list` read state is the authority (store/inbox.ts): a card shows
 * while its run is unread, and Settle marks it read. Opening a run reads it too, so the run you
 * opened from here keeps its card while it is on screen; it goes when you leave it or settle it.
 */
export interface CronInboxEntry {
  cron: InboxItem
  key: string
  /** The run as a list row, so ⌘1…9, drag order and settle-and-advance treat it like a chat. */
  row: SessionInfo
  startedAt: number
}

/** The run opened from its card: kept on screen after opening reads it. */
const $keptCronResult = atom<null | string>(null)

/** Pure: the runs that get a card. A run still going has nothing for you yet. */
export function cronInboxItems(items: readonly InboxItem[], focused: null | string, kept: null | string): InboxItem[] {
  return items.filter(item => !item.running && (item.unread || (item.session_id === kept && kept === focused)))
}

export function cronResultRow(item: InboxItem, profile: string, connectionId: null | string): SessionInfo {
  return {
    connection_id: connectionId || 'local',
    ended_at: item.delivered_at,
    id: item.session_id,
    input_tokens: 0,
    is_active: false,
    last_active: item.delivered_at,
    message_count: 0,
    model: null,
    output_tokens: 0,
    preview: item.preview || null,
    profile,
    source: 'cron',
    // Where it lists: when the result arrived.
    started_at: item.delivered_at,
    title: item.job_name,
    tool_call_count: 0
  }
}

/** The Inbox's result cards, minus any run the list already shows as a chat. Off while searching. */
export function useCronInboxEntries(searching: boolean, shown: readonly SessionInfo[]): CronInboxEntry[] {
  const items = useStore($inboxItems)
  const focused = useStore($focusedStoredSessionId)
  const kept = useStore($keptCronResult)
  const profile = useStore($activeGatewayProfile)
  const connectionId = useStore($activeConnectionId)

  if (searching) {
    return []
  }

  return cronInboxItems(items, focused, kept)
    .filter(item => !shown.some(row => row.id === item.session_id))
    .map(item => {
      const row = cronResultRow(item, profile, connectionId ?? null)

      return { cron: item, key: sessionRowKey(row), row, startedAt: item.delivered_at }
    })
}

const markRead = (sessionId: string) =>
  markInboxItemRead(sessionId).catch(error => notifyError(error, translateNow('inbox.markReadFailed')))

/** Opens the run the way the Routines list does (a run never closed opens view-only) and reads it. */
export function openCronResult(entry: CronInboxEntry, open: (sessionId: string, session: SessionInfo) => void) {
  const { cron, row } = entry
  $keptCronResult.set(cron.session_id)
  // The full row rides along so the open pins the run's owning connection and profile.
  openCronRun(inboxRun(cron, row.profile || 'default'), id => open(id, row))
  void markRead(cron.session_id)
}

export function settleCronResult(sessionId: string) {
  if ($keptCronResult.get() === sessionId) {
    $keptCronResult.set(null)
  }

  void markRead(sessionId)
}

/** The Inbox's Settle, with result cards settled by reading them (no shelf: Routines keeps runs). */
export function withCronSettle(
  triage: SessionTriageControls | undefined,
  entries: readonly CronInboxEntry[]
): SessionTriageControls | undefined {
  const keys = new Set(entries.map(entry => entry.key))

  return (
    triage && {
      ...triage,
      settle: row => (keys.has(sessionRowKey(row)) ? settleCronResult(row.id) : triage.settle(row))
    }
  )
}

export function CronResultCard({
  corner,
  drag,
  entry,
  onOpen,
  onSettle,
  selected
}: {
  corner: ReactNode
  drag?: InboxCardDrag
  entry: CronInboxEntry
  onOpen: () => void
  onSettle: () => void
  selected: boolean
}) {
  const { cron, row } = entry
  const agent = defaultAgentDisplayName(row.profile || 'default')
  const revealRef = useRevealWhenSelected<HTMLDivElement>(selected)

  return (
    <div
      aria-current={selected ? 'page' : undefined}
      className="portal-inbox-card"
      data-slot="inbox-cron-result"
      data-status={cron.unread ? 'unread' : undefined}
      onClick={onOpen}
      ref={revealRef}
      {...drag}
    >
      <div className="portal-inbox-meta">
        <AgentMark connectionId={row.connection_id} fallback={null} profile={row.profile || 'default'} size={16} />
        <span className="portal-inbox-agent">{agent}</span>
        {corner}
      </div>
      <button aria-label={`Scheduled result: ${cron.job_name}`} className="portal-inbox-title" type="button">
        <Clock aria-hidden className="portal-inbox-draft-pen" />
        {cron.job_name}
      </button>
      {cron.preview && <div className="portal-inbox-detail">{cron.preview}</div>}
      <div className="portal-row-triage" onClick={event => event.stopPropagation()}>
        <Tip label="Settle">
          <Button
            aria-label={`Settle: ${cron.job_name}`}
            className="portal-row-triage-button"
            onClick={onSettle}
            size="icon-xs"
            variant="ghost"
          >
            <Check aria-hidden />
          </Button>
        </Tip>
      </div>
    </div>
  )
}
