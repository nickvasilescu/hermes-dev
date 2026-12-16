import { useStore } from '@nanostores/react'
import { useState } from 'react'

import type { MenuKit } from '@/components/ui/actions-menu'
import { AgentMark } from '@/components/ui/agent-mark'
import { Codicon } from '@/components/ui/codicon'
import type { SessionInfo } from '@/hermes'
import { sessionTitle } from '@/lib/chat-runtime'
import { writeClipboardText } from '@/lib/clipboard'
import { loadTranscriptTurns, transcriptMarkdown } from '@/lib/session-transcript-text'
import { $autoSettleLocal, $autoSettleWrites, type ChatAutoSettle, chatAutoSettle, setChatAutoSettle } from '@/store/chat-auto-settle'
import { notify, notifyError } from '@/store/notifications'
import { defaultAgentDisplayName } from '@/store/profile'
import { hasLiveTurn, type SessionDotState } from '@/store/session-dot-state'
import { INDEFINITE_SNOOZE_UNTIL, settleSessions, snoozePresets } from '@/store/session-triage'
import { $renamedBranches, rowBranch } from '@/store/worktree-branch-names'

import { continueWithAgent, startChatInFolderOf } from './continue-with-agent'
import { findInChat } from './find-in-chat'
import { $regeneratingTitles, regenerateChatTitle } from './regenerate-chat-title'
import type { SessionMenuSlots } from './session-actions-menu'
import type { SessionTriageControls } from './session-row-triage'
import { formatWake, useSessionTriageCopy } from './session-triage-copy'
import { sessionRowKey } from './simplified-session-identity'
import {
  agentKey,
  sessionAgentKey,
  type SimplifiedAgent,
  useSimplifiedAgents,
  useSimplifiedOwner
} from './use-simplified-agents'

/**
 * The redesigned sidebar's additions to a chat's menu, after T3 Code's thread menu: Find in chat,
 * Settle and Snooze on top, Regenerate title after Rename, Copy ▸ (path, branch, the chat as
 * Markdown, its ID), New chat on <branch>, Continue with ▸ <agent> and Auto-settle ▸ (Follow
 * settings / Never). Mark as unread waits for a reply to finish and Archive for a run to stop.
 * Spread into the actions of an Inbox card or an Agents-view row.
 */

const ICON = '0.875rem'
const NO_SESSIONS: SessionInfo[] = []

interface SessionMenuExtrasInput {
  /** The row's live dot (store/session-dot-state.ts). */
  dot?: string
  /** Opens the chat the way a click on its row does (Find in chat opens it first). */
  open?: () => void
  row: SessionInfo
  triage?: SessionTriageControls
}

export function sessionMenuExtras({ dot, open, row, triage }: SessionMenuExtrasInput): SessionMenuSlots {
  return {
    copyItems: kit => <CopyRows kit={kit} row={row} />,
    extraItems: kit => <WorkRows kit={kit} row={row} triage={triage} />,
    hasReply: row.message_count > 1,
    leadItems: open || triage ? kit => <LeadRows kit={kit} open={open} row={row} triage={triage} /> : undefined,
    running: hasLiveTurn((dot ?? 'idle') as SessionDotState),
    titleItems: row.message_count > 0 ? kit => <RegenerateTitleRow kit={kit} row={row} /> : undefined
  }
}

/** Find in chat, then Settle / Snooze; the group ends in a separator. */
function LeadRows({
  kit,
  open,
  row,
  triage
}: {
  kit: MenuKit
  open?: () => void
  row: SessionInfo
  triage?: SessionTriageControls
}) {
  return (
    <>
      {open && (
        <kit.Item onSelect={() => findInChat(row.id, open)}>
          <Codicon name="search" size={ICON} />
          <span>Find in chat</span>
        </kit.Item>
      )}
      {triage ? <TriageRows controls={triage} kit={kit} row={row} /> : <kit.Separator />}
    </>
  )
}

/** Regenerate title: held (and saying so) while a title is being written for this chat. */
function RegenerateTitleRow({ kit, row }: { kit: MenuKit; row: SessionInfo }) {
  const busy = useStore($regeneratingTitles).includes(sessionRowKey(row))

  return (
    <kit.Item disabled={busy} onSelect={() => void regenerateChatTitle(row, sessionTitle(row))}>
      <Codicon name="sparkle" size={ICON} />
      <span>{busy ? 'Regenerating title…' : 'Regenerate title'}</span>
    </kit.Item>
  )
}

const AUTO_SETTLE_CHOICES: { label: string; value: ChatAutoSettle }[] = [
  { label: 'Follow settings', value: null },
  { label: 'Never', value: 'never' }
]

/** Auto-settle ▸ Follow settings / Never: whether the chat may settle by itself (its PR merging or
 *  closing). Kept by the chat's backend when it can, else on this machine (store/chat-auto-settle). */
function AutoSettleRows({ kit, row }: { kit: MenuKit; row: SessionInfo }) {
  const current = chatAutoSettle(row, useStore($autoSettleWrites), useStore($autoSettleLocal))

  return (
    <kit.Sub>
      <kit.SubTrigger>
        <Codicon name="pass" size={ICON} />
        <span>Auto-settle</span>
      </kit.SubTrigger>
      <kit.SubContent>
        {AUTO_SETTLE_CHOICES.map(({ label, value }) => (
          <kit.Item
            aria-checked={current === value}
            key={label}
            onSelect={() => {
              if (current !== value) {
                void setChatAutoSettle(row, value)
              }
            }}
            role="menuitemradio"
          >
            <span>{label}</span>
            {current === value && <Codicon className="ms-auto ps-2" name="check" size="0.75rem" />}
          </kit.Item>
        ))}
      </kit.SubContent>
    </kit.Sub>
  )
}

function TriageRows({ controls, kit, row }: { controls: SessionTriageControls; kit: MenuKit; row: SessionInfo }) {
  const copy = useSessionTriageCopy()
  const state = controls.stateOf(row)
  // Presets are read when the menu opens, as the hover clock's are.
  const [now] = useState(Date.now)

  return (
    <>
      {state === 'settled' ? (
        <kit.Item onSelect={() => controls.unsettle(row)}>
          <Codicon name="reply" size={ICON} />
          <span>{copy.unsettle}</span>
        </kit.Item>
      ) : (
        <kit.Item onSelect={() => controls.settle(row)}>
          <Codicon name="check" size={ICON} />
          <span>{copy.settle}</span>
        </kit.Item>
      )}
      {state === 'snoozed' ? (
        <kit.Item onSelect={() => controls.unsnooze(row)}>
          <Codicon name="clock" size={ICON} />
          <span>{copy.unsnooze}</span>
        </kit.Item>
      ) : (
        <kit.Sub>
          <kit.SubTrigger>
            <Codicon name="clock" size={ICON} />
            <span>{copy.snooze}</span>
          </kit.SubTrigger>
          <kit.SubContent>
            {snoozePresets(now).map(preset => (
              <kit.Item key={preset.id} onSelect={() => controls.snooze(row, preset.until)}>
                <span>{copy.presets[preset.id as keyof typeof copy.presets]}</span>
                <span className="ms-auto ps-4 whitespace-nowrap text-(--ui-text-tertiary)">
                  {formatWake(preset.until, now)}
                </span>
              </kit.Item>
            ))}
            <kit.Item onSelect={() => controls.snooze(row, INDEFINITE_SNOOZE_UNTIL)}>
              <span>{copy.indefinite}</span>
            </kit.Item>
          </kit.SubContent>
        </kit.Sub>
      )}
      <kit.Separator />
    </>
  )
}

/** Copy `text` and say so; a failed copy says that instead. */
export async function copyToClipboard(what: string, text: () => Promise<string> | string): Promise<void> {
  try {
    await writeClipboardText(await text())
    notify({ durationMs: 2_000, kind: 'success', message: `Copied ${what}` })
  } catch (error) {
    notifyError(error, `Couldn't copy ${what}`)
  }
}

function CopyRows({ kit, row }: { kit: MenuKit; row: SessionInfo }) {
  const branch = rowBranch(row, useStore($renamedBranches))
  const cwd = row.cwd?.trim() || ''

  return (
    <kit.Sub>
      <kit.SubTrigger>
        <Codicon name="copy" size={ICON} />
        <span>Copy</span>
      </kit.SubTrigger>
      <kit.SubContent>
        {cwd && (
          <kit.Item onSelect={() => void copyToClipboard('the path', () => cwd)}>
            <Codicon name="folder" size={ICON} />
            <span>Path</span>
          </kit.Item>
        )}
        {branch && (
          <kit.Item onSelect={() => void copyToClipboard('the branch', () => branch)}>
            <Codicon name="git-branch" size={ICON} />
            <span>Branch</span>
          </kit.Item>
        )}
        <kit.Item
          onSelect={() =>
            void copyToClipboard('the chat', async () =>
              transcriptMarkdown(await loadTranscriptTurns(row.id, row.profile))
            )
          }
        >
          <Codicon name="comment-discussion" size={ICON} />
          <span>Chat as Markdown</span>
        </kit.Item>
        <kit.Item onSelect={() => void copyToClipboard('the chat ID', () => row.id)}>
          <Codicon name="key" size={ICON} />
          <span>Chat ID</span>
        </kit.Item>
      </kit.SubContent>
    </kit.Sub>
  )
}

/** The route a new chat for `agent` is created on: the agent's machine, else the window's owner. */
function agentRoute(agent: Pick<SimplifiedAgent, 'connectionId' | 'profile' | 'targetProfile'>, owner: null | string) {
  return {
    connectionId: agent.connectionId ?? owner ?? 'local',
    profile: agent.profile,
    ...(agent.targetProfile ? { targetProfile: agent.targetProfile } : {})
  }
}

function WorkRows({ kit, row, triage }: { kit: MenuKit; row: SessionInfo; triage?: SessionTriageControls }) {
  const owner = useSimplifiedOwner()
  const branch = rowBranch(row, useStore($renamedBranches))
  const cwd = row.cwd?.trim() || ''
  const ownRoute = agentRoute({ connectionId: row.connection_id || null, profile: row.profile || 'default' }, owner)

  return (
    <>
      {branch && cwd && (
        <kit.Item onSelect={() => void startChatInFolderOf(row, ownRoute)}>
          <Codicon name="git-branch" size={ICON} />
          <span className="truncate">New chat on {branch}</span>
        </kit.Item>
      )}
      <ContinueWithRows
        kit={kit}
        owner={owner}
        row={row}
        settle={triage?.settle ?? (chat => settleSessions([sessionRowKey(chat)]))}
      />
      <AutoSettleRows kit={kit} row={row} />
    </>
  )
}

function ContinueWithRows({
  kit,
  owner,
  row,
  settle
}: {
  kit: MenuKit
  owner: null | string
  row: SessionInfo
  settle: (row: SessionInfo) => void
}) {
  const { agents } = useSimplifiedAgents(NO_SESSIONS)
  const own = sessionAgentKey(row, owner)
  const ownAgent = agents.find(agent => agentKey(agent) === own)
  const fromAgent = ownAgent?.label ?? defaultAgentDisplayName(row.profile || 'default')
  const machines = new Set(agents.map(agent => agent.gateway)).size
  // The chat's own agent leads, as a fresh chat that starts from the brief (a long chat's clean
  // restart), so the item is useful with a single agent too.
  const targets: ContinueTarget[] = [
    {
      agent: ownAgent ?? { connectionId: row.connection_id || null, profile: row.profile || 'default' },
      id: 'own',
      label: `${fromAgent} (new chat)`
    },
    ...agents
      .filter(agent => agentKey(agent) !== own)
      .map(agent => ({ agent, id: agent.id, label: agent.label, machine: machines > 1 ? agent.gateway : undefined }))
  ]

  return (
    <kit.Sub>
      <kit.SubTrigger>
        <Codicon name="arrow-swap" size={ICON} />
        <span>Continue with</span>
      </kit.SubTrigger>
      <kit.SubContent>
        {targets.map(({ agent, id, label, machine }) => (
          <kit.Item
            key={id}
            onSelect={() =>
              void continueWithAgent({ fromAgent, row, settle, target: agentRoute(agent, owner), targetLabel: label })
            }
          >
            <AgentMark connectionId={agent.connectionId} fallback={null} profile={agent.profile} size={14} />
            <span>{label}</span>
            {machine && <span className="ms-auto ps-4 whitespace-nowrap text-(--ui-text-tertiary)">{machine}</span>}
          </kit.Item>
        ))}
      </kit.SubContent>
    </kit.Sub>
  )
}

interface ContinueTarget {
  agent: Pick<SimplifiedAgent, 'connectionId' | 'profile' | 'targetProfile'>
  id: string
  label: string
  /** The agent's machine, named when the agents span several. */
  machine?: string
}
