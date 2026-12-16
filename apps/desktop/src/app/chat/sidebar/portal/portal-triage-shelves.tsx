import { useStore } from '@nanostores/react'
import { type ComponentProps, type ReactNode, useState } from 'react'

import type { SessionInfo } from '@/hermes'
import { Check, ChevronDown, ChevronRight, Clock } from '@/lib/icons'
import { persistentAtom } from '@/lib/persisted'
import { $sessionDotStateById } from '@/store/session-dot-state'
import { $sessionTriage, INDEFINITE_SNOOZE_UNTIL } from '@/store/session-triage'

import { formatWake, useSessionTriageCopy } from '../session-triage-copy'
import { sessionRowKey } from '../simplified-session-identity'
import { SimplifiedSessionList } from '../simplified-session-list'

type ListProps = Omit<ComponentProps<typeof SimplifiedSessionList>, 'sessions' | 'showAgent' | 'onReorder' | 'cap'>

/** Which shelves are open. Global: a presentation preference of this window, not chat data. */
const $openShelves = persistentAtom<{ settled?: boolean; snoozed?: boolean }>('hermes.desktop.triageShelvesOpen', {})

/**
 * The inbox's out-trays, folded at the foot of the chat list: Snoozed (soonest wake first) and
 * Settled. Each opens into a flat list with the agent named on every row, and the same hover
 * actions read in reverse (Unsnooze, Move back). A background result lands in the shelf, not the
 * inbox: the folded head counts the chats with one you have not opened ("2 new").
 */
export function PortalTriageShelves({
  agentLabel,
  listProps,
  settled,
  snoozed
}: {
  agentLabel: (row: SessionInfo) => null | string
  listProps: ListProps
  settled: SessionInfo[]
  snoozed: SessionInfo[]
}) {
  const copy = useSessionTriageCopy()
  const open = useStore($openShelves)
  const record = useStore($sessionTriage)
  const dots = useStore($sessionDotStateById)
  const [now] = useState(Date.now)

  if (settled.length === 0 && snoozed.length === 0) {
    return null
  }

  const nextWake = snoozed
    .map(row => record[sessionRowKey(row)]?.snoozedUntil)
    .find((until): until is number => until !== undefined && until < INDEFINITE_SNOOZE_UNTIL)

  const fresh = (rows: SessionInfo[]) => rows.filter(row => dots[row.id] === 'unread').length

  const shelf = (id: 'settled' | 'snoozed', label: string, rows: SessionInfo[], icon: ReactNode, hint?: string) =>
    rows.length > 0 && (
      <section className="portal-triage-shelf" data-open={open[id] || undefined} data-slot={`triage-shelf-${id}`}>
        <button
          aria-expanded={Boolean(open[id])}
          className="portal-triage-shelf-head"
          onClick={() => {
            const current = $openShelves.get()
            $openShelves.set({ ...current, [id]: !current[id] })
          }}
          type="button"
        >
          <span aria-hidden="true" className="portal-triage-shelf-icon">
            {icon}
          </span>
          <span className="portal-triage-shelf-label">{label}</span>
          {hint && <span className="portal-triage-shelf-hint">{hint}</span>}
          {fresh(rows) > 0 && (
            <span className="portal-triage-shelf-new" data-slot="triage-shelf-new">
              {copy.newResults(fresh(rows))}
            </span>
          )}
          <span className="portal-triage-shelf-count">{rows.length}</span>
          <span aria-hidden="true" className="portal-triage-shelf-chevron">
            {open[id] ? <ChevronDown /> : <ChevronRight />}
          </span>
        </button>
        {open[id] && (
          <div className="portal-triage-shelf-rows">
            <SimplifiedSessionList {...listProps} agentLabel={agentLabel} sessions={rows} showAgent />
          </div>
        )}
      </section>
    )

  return (
    <div className="portal-triage-shelves" data-slot="triage-shelves">
      {shelf(
        'snoozed',
        copy.snoozedShelf,
        snoozed,
        <Clock />,
        nextWake !== undefined ? copy.wakesAt(formatWake(nextWake, now)) : undefined
      )}
      {shelf('settled', copy.settledShelf, settled, <Check />)}
    </div>
  )
}
