import { useStore } from '@nanostores/react'
import { useEffect, useMemo, useState } from 'react'

import type { SessionInfo } from '@/hermes'
import {
  $agentTriage,
  type AgentAttentionKind,
  type AgentQuietReason,
  agentQuietReason,
  type AgentSurfacePolicy,
  restoreAgentEntry,
  setAgentSurfacePolicy,
  settleAgent,
  snoozeAgent,
  wakeAgent
} from '@/store/agent-triage'
import { activePortalProjects, type AgentPortalProjects, agentPortalProjectsFor } from '@/store/portal-projects'
import { $sessionDotStateById } from '@/store/session-dot-state'
import { $failedTurnAtBySession } from '@/store/session-failed-turn'
import {
  $sessionTriage,
  INDEFINITE_SNOOZE_UNTIL,
  offerTriageUndo,
  sessionTriageState,
  settleSessions
} from '@/store/session-triage'
import { $triageInputIds, triageInputFacts } from '@/store/session-triage-input'

import { sessionOwnerKey, sessionRowKey } from '../simplified-session-identity'
import { useAgentSidebarAttention } from '../use-agent-sidebar-attention'
import { agentKey, agentOwner, sessionAgentKey, type SimplifiedAgent } from '../use-simplified-agents'

/** What an agent's menu needs to Settle / Snooze it and set what brings it back. */
export interface AgentTriageMenu {
  reason: AgentQuietReason
  policy: AgentSurfacePolicy
  snoozedUntil?: number
  onSettle: () => void
  onSnooze: (until: number) => void
  onWake: () => void
  onPolicy: (policy: AgentSurfacePolicy) => void
}

export interface QuietAgent {
  agent: SimplifiedAgent
  reason: Exclude<AgentQuietReason, null>
  snoozedUntil?: number
  /** Live attention that is not loud enough to wake it (a running turn, an unread result). */
  attention?: AgentAttentionKind
  triagedChats: number
}

interface QuietAgentsInput {
  agents: SimplifiedAgent[]
  owner: null | string
  /** Every non-archived chat the sidebar knows, triaged ones included. */
  allSessions: SessionInfo[]
  /** The chats the resting list holds under an agent (triaged ones already out). */
  chatsOf: (agent: SimplifiedAgent) => SessionInfo[]
  /** Pinned chats live in Pinned, not under their agent. */
  pinnedKeys?: ReadonlySet<string>
  allProjects: Record<string, AgentPortalProjects>
  /** Older pages the card would still list. */
  hasMore?: (agent: SimplifiedAgent) => boolean
  /** Hidden agents keep their own section; hidden wins. */
  hidden: ReadonlySet<string>
  selectedKey: string
  /** Whether a stored chat is on screen: only then is `selectedKey` "the agent you are in". */
  viewingChat: boolean
  /** A search or a status/archived filter lists everything: nothing folds away then. */
  query: string
  filtering?: boolean
}

/** Agent keys the explicitly quiet agents' live attention currently names. */
type AttentionByKey = Record<string, AgentAttentionKind>

/**
 * Reads attention only while some agent is explicitly quiet (as Hidden agents does), and reports
 * it up only when it changes, so the list does not re-render on every runtime signal.
 */
export function QuietAgentAttentionProbe({
  agents,
  onChange,
  sessions
}: {
  agents: SimplifiedAgent[]
  onChange: (next: AttentionByKey) => void
  sessions: SessionInfo[]
}) {
  const attention = useAgentSidebarAttention(agents, sessions)
  const serialized = JSON.stringify(
    Object.fromEntries(
      agents
        .map(agent => [agentKey(agent), attention.get(agent.id)?.kind] as const)
        .filter((entry): entry is readonly [string, AgentAttentionKind] => Boolean(entry[1]))
        .sort(([a], [b]) => a.localeCompare(b))
    )
  )

  useEffect(() => onChange(JSON.parse(serialized) as AttentionByKey), [onChange, serialized])

  return null
}

function useAgentSnoozeClock(soonest: number | undefined) {
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    if (soonest === undefined || soonest >= INDEFINITE_SNOOZE_UNTIL) {
      return
    }

    const timer = window.setTimeout(
      () => setNow(Date.now()),
      Math.min(Math.max(0, soonest - Date.now()) + 250, 3_600_000)
    )

    return () => window.clearTimeout(timer)
  }, [now, soonest])

  return now
}

export function useQuietAgents(input: QuietAgentsInput) {
  const record = useStore($agentTriage)
  const chatTriage = useStore($sessionTriage)
  const dots = useStore($sessionDotStateById)
  const failedAt = useStore($failedTurnAtBySession)
  const inputs = useStore($triageInputIds)
  const [attention, setAttention] = useState<AttentionByKey>({})

  const soonest = Object.values(record)
    .map(entry => entry.snoozedUntil)
    .filter((until): until is number => until !== undefined && until > Date.now())
    .sort((a, b) => a - b)[0]

  const now = useAgentSnoozeClock(soonest)

  const explicit = useMemo(
    () =>
      input.agents.filter(agent => {
        const entry = record[agentKey(agent)]

        return entry?.quietSince !== undefined || (entry?.snoozedUntil ?? 0) > now
      }),
    [input.agents, now, record]
  )

  const triagedByAgent = useMemo(() => {
    const counts = new Map<string, number>()

    for (const row of input.allSessions) {
      const state = sessionTriageState(
        chatTriage[sessionRowKey(row)],
        {
          ...triageInputFacts(row, inputs, dots[row.id]),
          failedAt: failedAt[sessionOwnerKey(row)] ?? failedAt[row.id],
          lastUserMessageAt: row.last_user_message_at
        },
        now
      )

      if (state) {
        const key = sessionAgentKey(row, input.owner)
        counts.set(key, (counts.get(key) ?? 0) + 1)
      }
    }

    return counts
  }, [chatTriage, dots, failedAt, input.allSessions, input.owner, inputs, now])

  const quiet = new Map<string, QuietAgent>()
  const listedChats = (agent: SimplifiedAgent) =>
    input.chatsOf(agent).filter(row => !row.provisional && !input.pinnedKeys?.has(sessionRowKey(row)))
  const otherContent = (agent: SimplifiedAgent) =>
    Boolean(input.hasMore?.(agent)) ||
    activePortalProjects(agentPortalProjectsFor(input.allProjects, agentOwner(agent)).projects).length > 0

  if (!input.query && !input.filtering) {
    for (const agent of input.agents) {
      const key = agentKey(agent)

      if (input.hidden.has(key)) {
        continue
      }

      const entry = record[key]
      const triagedChats = triagedByAgent.get(key) ?? 0

      const reason = agentQuietReason({
        attention: attention[key],
        entry,
        now,
        otherContent: otherContent(agent),
        restingChats: listedChats(agent).length,
        selected: input.viewingChat && key === input.selectedKey,
        triagedChats
      })

      if (reason) {
        quiet.set(key, { agent, attention: attention[key], reason, snoozedUntil: entry?.snoozedUntil, triagedChats })
      }
    }
  }

  const probe =
    explicit.length > 0 ? (
      <QuietAgentAttentionProbe agents={explicit} onChange={setAttention} sessions={input.allSessions} />
    ) : null

  const menuFor = (agent: SimplifiedAgent): AgentTriageMenu => {
    const key = agentKey(agent)
    const entry = record[key]
    const label = agent.label
    const message = (verb: string) => (count: number) => (count === 1 ? `${verb} ${label}` : `${verb} ${count} agents`)

    return {
      policy: entry?.policy ?? 'needs-me',
      reason: quiet.get(key)?.reason ?? null,
      snoozedUntil: entry?.snoozedUntil,
      onSettle: () => {
        // Settling an agent settles the chats it is showing too: done is done.
        const previousChats = settleSessions(listedChats(agent).map(row => sessionRowKey(row)))
        const previousAgent = settleAgent(key)

        offerTriageUndo({
          alsoRestore: () => restoreAgentEntry(key, previousAgent),
          count: 1,
          kind: 'agent-settled',
          message: message('Settled'),
          previous: previousChats,
          undoLabel: 'Undo'
        })
      },
      onSnooze: until => {
        const previousAgent = snoozeAgent(key, until)

        offerTriageUndo({
          alsoRestore: () => restoreAgentEntry(key, previousAgent),
          count: 1,
          kind: 'agent-snoozed',
          message: message('Snoozed'),
          previous: {},
          undoLabel: 'Undo'
        })
      },
      onWake: () => {
        const previousAgent =
          entry?.quietSince === undefined && entry?.snoozedUntil === undefined
            ? setAgentSurfacePolicy(key, 'always')
            : wakeAgent(key)

        offerTriageUndo({
          alsoRestore: () => restoreAgentEntry(key, previousAgent),
          count: 1,
          kind: 'agent-woken',
          message: message('Showing'),
          previous: {},
          undoLabel: 'Undo'
        })
      },
      onPolicy: policy => void setAgentSurfacePolicy(key, policy)
    }
  }

  return { menuFor, probe, quiet }
}
