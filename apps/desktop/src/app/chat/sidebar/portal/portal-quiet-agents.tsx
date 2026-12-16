import { useStore } from '@nanostores/react'
import { useEffect, useState } from 'react'

import { Button } from '@/components/ui/button'
import { RowButton } from '@/components/ui/row-button'
import { ChevronDown, ChevronRight } from '@/lib/icons'
import { persistentAtom } from '@/lib/persisted'
import { $quietSidebarAgentKeys } from '@/store/agent-triage'
import { INDEFINITE_SNOOZE_UNTIL } from '@/store/session-triage'

import { formatWake } from '../session-triage-copy'
import { SimplifiedBotChatRow } from '../simplified-bot-chat-row'

import type { QuietAgent, useQuietAgents } from './use-quiet-agents'

/** Whether the quiet line is open. A presentation preference of this window. */
const $quietAgentsOpen = persistentAtom<boolean>('hermes.desktop.quietAgentsOpen', false, {
  decode: raw => raw === 'true',
  encode: value => (value ? 'true' : null)
})

function describe(entry: QuietAgent, now: number): string {
  const live = entry.attention === 'running' ? 'Working' : entry.attention === 'unread' ? 'Result ready' : null

  if (entry.reason === 'snoozed') {
    const wake =
      entry.snoozedUntil === undefined || entry.snoozedUntil >= INDEFINITE_SNOOZE_UNTIL
        ? 'until you wake it'
        : `wakes ${formatWake(entry.snoozedUntil, now)}`

    return live ? `${live} · snoozed, ${wake}` : `Snoozed · ${wake}`
  }

  if (entry.reason === 'all-settled') {
    return entry.triagedChats === 1 ? 'Its chat is settled' : `All ${entry.triagedChats} chats settled`
  }

  return live ? `${live} · surfaces when it needs you` : 'Surfaces when it needs you'
}

/**
 * The quiet line (v3 "agent inbox zero"): agents that do not need you, folded into one row under
 * the list. Open, each is one slim line with what it is doing and a Show button. An agent walks
 * back into the list by itself when it asks a question, needs an approval or fails.
 */
export function PortalQuietAgents({
  allClear,
  entries,
  onShow
}: {
  /** Nothing else is in the list: say so, inbox-zero style. */
  allClear: boolean
  entries: QuietAgent[]
  onShow: (entry: QuietAgent) => void
}) {
  const open = useStore($quietAgentsOpen)
  const [now] = useState(Date.now)
  const working = entries.filter(entry => entry.attention === 'running').length
  const nextWake = entries
    .map(entry => (entry.reason === 'snoozed' ? entry.snoozedUntil : undefined))
    .filter((until): until is number => until !== undefined && until < INDEFINITE_SNOOZE_UNTIL)
    .sort((a, b) => a - b)[0]

  const label =
    working > 0
      ? `${working} ${working === 1 ? 'agent' : 'agents'} working quietly`
      : `${entries.length} quiet ${entries.length === 1 ? 'agent' : 'agents'}`

  return (
    <section aria-label="Quiet agents" className="portal-quiet-agents" data-slot="quiet-agents">
      {allClear && (
        <div className="portal-quiet-clear" role="status">
          <strong>All clear.</strong>
          <span>Nothing needs you. An agent comes back here the moment it does.</span>
        </div>
      )}
      <RowButton
        aria-expanded={open}
        className="portal-hidden-heading portal-quiet-heading"
        onClick={() => $quietAgentsOpen.set(!open)}
      >
        <span aria-hidden="true" className="portal-quiet-pulse" data-working={working > 0 || undefined}>
          <span />
          <span />
          <span />
        </span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {nextWake !== undefined && <span className="portal-quiet-next">next {formatWake(nextWake, now)}</span>}
        <span className="portal-hidden-count">{entries.length}</span>
        {open ? <ChevronDown aria-hidden /> : <ChevronRight aria-hidden />}
      </RowButton>
      {open && (
        <div className="portal-hidden-rows">
          {entries.map(entry => (
            <div className="portal-hidden-row portal-quiet-row" data-quiet={entry.reason} key={entry.agent.id}>
              <SimplifiedBotChatRow agent={entry.agent} appearance="hidden" summary={describe(entry, now)} />
              <Button
                aria-label={`Show ${entry.agent.label} in the chat list`}
                className="portal-hidden-show"
                onClick={() => onShow(entry)}
                size="sm"
                variant="outline"
              >
                {entry.reason === 'all-settled' ? 'Keep' : 'Show'}
              </Button>
            </div>
          ))}
        </div>
      )}
    </section>
  )
}

/** The list's foot: the attention probe (while some agent is quiet by hand) and the quiet line. */
export function PortalQuietLine({
  machinesShown,
  quietAgents
}: {
  machinesShown: number
  quietAgents: ReturnType<typeof useQuietAgents>
}) {
  const entries = [...quietAgents.quiet.values()]
  const keys = [...quietAgents.quiet.keys()].sort().join('\n')

  // The Agents header counts what the section lists, so it leaves quiet agents out as it does hidden.
  useEffect(() => {
    $quietSidebarAgentKeys.set(keys ? keys.split('\n') : [])

    return () => $quietSidebarAgentKeys.set([])
  }, [keys])

  return (
    <>
      {quietAgents.probe}
      {entries.length > 0 && (
        <PortalQuietAgents
          allClear={machinesShown === 0}
          entries={entries}
          onShow={entry => quietAgents.menuFor(entry.agent).onWake()}
        />
      )}
    </>
  )
}
