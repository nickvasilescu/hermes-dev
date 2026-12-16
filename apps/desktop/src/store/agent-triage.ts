import { atom } from 'nanostores'

import { persistentAtom } from '@/lib/persisted'

/**
 * Agent-level Settle & Snooze: the "quiet line". An agent that does not need you folds out of the
 * chat list into one "Working quietly" row, and comes back on its own the moment it does.
 *
 * - Settle agent: a standing "only show me when you need me" mode, until woken by hand.
 * - Snooze agent: the same, until a time.
 * - Surface policy: what brings a quiet agent back. Questions, approvals and failures always do;
 *   `finishes` adds finished results; `always` opts the agent out of quieting entirely, including
 *   the automatic fold below.
 * - Automatic fold: an agent whose every chat is settled or snoozed has nothing to show, so it folds
 *   into the quiet line without being asked. Settling chats is enough; agents clear themselves out.
 *
 * Keyed by `agentKey` (machine · profile). Renderer-owned, like chat triage.
 */

export type AgentSurfacePolicy = 'needs-me' | 'finishes' | 'always'

export interface AgentTriageEntry {
  /** ms epoch the agent was settled (quiet until woken). */
  quietSince?: number
  /** ms epoch the agent snooze ends. */
  snoozedUntil?: number
  policy?: AgentSurfacePolicy
}

export type AgentTriageRecord = Record<string, AgentTriageEntry>

/** Why an agent sits in the quiet line, or null when it shows as a card. */
export type AgentQuietReason = 'settled' | 'snoozed' | 'all-settled' | null

/** The attention kinds the sidebar already derives per agent (use-agent-sidebar-attention). */
export type AgentAttentionKind = 'approval' | 'input' | 'failed' | 'running' | 'unread'

const NEEDS_ME: ReadonlySet<AgentAttentionKind> = new Set(['approval', 'input', 'failed'])

function sanitize(value: unknown): AgentTriageRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {}
  }

  const out: AgentTriageRecord = {}

  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!raw || typeof raw !== 'object') {
      continue
    }

    const { policy, quietSince, snoozedUntil } = raw as Record<string, unknown>
    const entry: AgentTriageEntry = {}

    if (typeof quietSince === 'number' && Number.isFinite(quietSince)) {
      entry.quietSince = quietSince
    }

    if (typeof snoozedUntil === 'number' && Number.isFinite(snoozedUntil)) {
      entry.snoozedUntil = snoozedUntil
    }

    if (policy === 'needs-me' || policy === 'finishes' || policy === 'always') {
      entry.policy = policy
    }

    if (Object.keys(entry).length) {
      out[key] = entry
    }
  }

  return out
}

export const $agentTriage = persistentAtom<AgentTriageRecord>(
  'hermes.desktop.agentTriage',
  {},
  {
    decode: raw => sanitize(JSON.parse(raw)),
    encode: value => (Object.keys(value).length ? JSON.stringify(value) : null)
  }
)

/** Agent keys folded into the quiet line right now (published by the list, read by its count). */
export const $quietSidebarAgentKeys = atom<readonly string[]>([])

/** Whether an attention signal brings a quiet agent back, under its policy. */
export function attentionWakes(kind: AgentAttentionKind | undefined, policy: AgentSurfacePolicy = 'needs-me') {
  if (!kind) {
    return false
  }

  return NEEDS_ME.has(kind) || (policy === 'finishes' && kind === 'unread')
}

/** Pure: should this agent fold into the quiet line right now? */
export function agentQuietReason(input: {
  entry: AgentTriageEntry | undefined
  /** Chats the resting list shows under the agent (triaged ones already filtered out). */
  restingChats: number
  /** Chats of the agent's that are settled or snoozed right now. */
  triagedChats: number
  /** Anything else the card would list (projects, older pages): an agent with those stays a card. */
  otherContent: boolean
  attention: AgentAttentionKind | undefined
  /** The agent of the chat on screen never folds away by itself (an explicit Settle still folds it). */
  selected: boolean
  now: number
}): AgentQuietReason {
  const policy = input.entry?.policy ?? 'needs-me'

  if (policy === 'always' || attentionWakes(input.attention, policy)) {
    return null
  }

  if (input.entry?.snoozedUntil !== undefined && input.entry.snoozedUntil > input.now) {
    return 'snoozed'
  }

  if (input.entry?.quietSince !== undefined) {
    return 'settled'
  }

  if (!input.selected && input.restingChats === 0 && input.triagedChats > 0 && !input.otherContent) {
    return 'all-settled'
  }

  return null
}

function write(key: string, change: (entry: AgentTriageEntry) => AgentTriageEntry) {
  const current = $agentTriage.get()
  const next = change(current[key] ?? {})
  const record = { ...current }

  if (next.quietSince !== undefined || next.snoozedUntil !== undefined || (next.policy && next.policy !== 'needs-me')) {
    record[key] = next
  } else {
    delete record[key]
  }

  $agentTriage.set(record)

  return current[key]
}

/** Each returns the agent's previous entry, for undo. */
export function settleAgent(key: string, now = Date.now()) {
  return write(key, entry => ({ policy: entry.policy, quietSince: now }))
}

export function snoozeAgent(key: string, until: number) {
  return write(key, entry => ({ policy: entry.policy, snoozedUntil: until }))
}

export function wakeAgent(key: string) {
  return write(key, entry => ({ policy: entry.policy }))
}

export function setAgentSurfacePolicy(key: string, policy: AgentSurfacePolicy) {
  return write(key, entry => ({ ...entry, policy }))
}

export function restoreAgentEntry(key: string, previous: AgentTriageEntry | undefined) {
  write(key, () => previous ?? {})
}
