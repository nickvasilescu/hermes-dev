import './portal-inbox-pins.css'

import { useStore } from '@nanostores/react'
import { useMemo } from 'react'

import { AgentOrb } from '@/components/ui/agent-orb'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { RowButton } from '@/components/ui/row-button'
import { Tip } from '@/components/ui/tooltip'
import { useI18n } from '@/i18n'
import { Pin } from '@/lib/icons'
import { useStoreSelector, useStoresSelector } from '@/lib/use-session-slice'
import { $openBotChat, $pendingBotOpen } from '@/plugins/hermes-bots/bot-state'
import { CANONICAL_CHAT_TITLE } from '@/plugins/hermes-bots/canonical-chat'
import {
  $botAttention,
  $botMeta,
  $lastRoster,
  botAttentionHint,
  botRosterKey,
  botSelectionKey
} from '@/plugins/hermes-bots/data'
import { isBotHidden } from '@/plugins/hermes-bots/hidden-bots'
import { botsText } from '@/plugins/hermes-bots/i18n'
import { displayName } from '@/plugins/hermes-bots/labels'
import { openRosterBot } from '@/plugins/hermes-bots/roster-actions'
import { botRosterMeta, botWorkspaceOwnerKey, resolveBotConnectionRoute } from '@/plugins/hermes-bots/routing'
import { screenBotOwnFirst } from '@/plugins/hermes-bots/screen-portal'
import type { RosterRow } from '@/plugins/hermes-bots/types'
import { $hiddenSidebarAgents, agentSidebarKey } from '@/store/agent-sidebar-preferences'
import { $focusedAgentOwner } from '@/store/focused-agent'
import { type SessionDotState, sessionStatusBucket, sessionStatusRank } from '@/store/session-dot-state'
import { $failedTurnAtBySession } from '@/store/session-failed-turn'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { $sessionRowDot } from '@/store/session-row-dot'
import { $botChatScopes, $sessionTiles } from '@/store/session-states'
import { secondaryWindowOwnerRoute } from '@/store/windows'

import { useBotModeLoaded } from '../simplified-bot-chat-row'
import { sessionOwnerKey } from '../simplified-session-identity'

import { setSidebarAgentPinned, sidebarAgentPinned } from './portal-agent-pins'
import { useRevealWhenSelected } from './portal-reveal'

interface InboxProfile {
  bot: RosterRow
  label: string
  pinned: boolean
}

export function inboxBotOwner(bot: RosterRow) {
  return {
    connectionId: bot.route?.connectionId || bot.connectionId || null,
    profile: bot.route?.targetProfile || bot.targetProfile || bot.name
  }
}

/** Same owner as the Agents menu: the profile's own row wins over an alias serving it. */
function visibleOwners(roster: RosterRow[], hidden: string[]) {
  const connection = secondaryWindowOwnerRoute()?.connectionId
  const owners = new Map<string, RosterRow>()

  for (const bot of roster) {
    const owner = inboxBotOwner(bot)
    const key = agentSidebarKey(owner)

    if (bot.ghost || bot.sourceMissing || bot.unserved || hidden.includes(key)) {
      continue
    }

    if (resolveBotConnectionRoute(bot).status === 'owner_removed') {
      continue
    }

    if (connection && connection !== (owner.connectionId || 'local')) {
      continue
    }

    if (owner.profile === bot.name || screenBotOwnFirst(owner, roster) === bot) {
      owners.set(key, bot)
    }
  }

  return [...owners.values()]
}

export function useInboxProfiles() {
  const loaded = useBotModeLoaded()
  const roster = useStore($lastRoster)
  const meta = useStore($botMeta)
  const hidden = useStore($hiddenSidebarAgents)

  const profiles = useMemo(
    () =>
      loaded
        ? visibleOwners(roster, hidden)
            .filter(bot => !isBotHidden(bot, meta))
            .map(bot => ({
              bot,
              label: displayName(bot, botRosterMeta(bot, meta)),
              pinned: sidebarAgentPinned(bot, meta)
            }))
        : [],
    [loaded, roster, meta, hidden]
  )

  return { profiles, roster: loaded ? roster : [] }
}

/** Keep the single-contact shelf quiet; qualify only names that would be identical here. */
function labelAmong({ bot, label }: InboxProfile, peers: InboxProfile[]) {
  const duplicate = peers.some(peer => peer.bot !== bot && peer.label === label)
  const machine = bot.connectionLabel || bot.connectionId || botsText().bot.thisDevice

  return duplicate ? `${label} · ${machine}` : label
}

export function InboxPinMenu() {
  const { t } = useI18n()
  const { profiles } = useInboxProfiles()

  if (!profiles.length) {
    return null
  }

  return (
    <DropdownMenu>
      <Tip label={t.simplifiedAgents.managePinnedAgents}>
        <DropdownMenuTrigger asChild>
          <Button aria-label={t.simplifiedAgents.managePinnedAgents} size="icon" variant="ghost">
            <Pin aria-hidden />
          </Button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="max-w-72 min-w-48">
        <DropdownMenuLabel>{t.simplifiedAgents.pinnedAgents}</DropdownMenuLabel>
        {profiles.map(profile => (
          <DropdownMenuCheckboxItem
            checked={profile.pinned}
            key={botRosterKey(profile.bot)}
            onCheckedChange={next => void setSidebarAgentPinned(profile.bot, next)}
            onSelect={event => event.preventDefault()}
          >
            <AgentOrb connectionId={profile.bot.connectionId} profile={profile.bot.name} size={20} />
            <span className="truncate">{labelAmong(profile, profiles)}</span>
          </DropdownMenuCheckboxItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

export function InboxProfilePins({ pins }: { pins: InboxProfile[] }) {
  const { t } = useI18n()

  if (!pins.length) {
    return null
  }

  return (
    <div aria-label={t.simplifiedAgents.pinnedAgents} className="portal-inbox-pins" role="group">
      {pins.map(profile => (
        <ProfilePin key={botRosterKey(profile.bot)} name={labelAmong(profile, pins)} profile={profile} />
      ))}
    </div>
  )
}

/** The registry id, its compression tip, and the open claim (before the roster has caught up). */
export function botChatIds(bot: RosterRow, opened: ReturnType<typeof $openBotChat.get>): string[] {
  const chat = bot.canonical_session
  const claim = opened?.key === botRosterKey(bot) ? opened : null

  return [chat?.resolved_id, chat?.id, claim?.openedSessionId, claim?.openedRegistryId].filter((id): id is string =>
    Boolean(id)
  )
}

/** Shared by contact selection, Bot Chat cards and the keyboard advance targets. */
export function useInboxBotIdentity() {
  const focused = useStore($focusedStoredSessionId)
  const opened = useStore($openBotChat)
  const roster = useStore($lastRoster)
  const owner = useStoreSelector($focusedAgentOwner, route => route && agentSidebarKey(route))
  const workspace = useStoresSelector([$sessionTiles, $botChatScopes], () => {
    if (!focused) {
      return null
    }

    const scope = $sessionTiles.get().find(tile => tile.storedSessionId === focused) ?? $botChatScopes.get()[focused]

    return scope?.workspaceMode === 'bots' && scope.workspaceTabTitle === CANONICAL_CHAT_TITLE
      ? scope.workspaceOwnerKey
      : null
  })

  const allIdsOf = (bot: RosterRow) => {
    const ids = botChatIds(bot, opened)

    if (focused && workspace === botWorkspaceOwnerKey(bot) && !ids.includes(focused)) {
      ids.push(focused)
    }

    return ids
  }

  const idsOf = (bot: RosterRow) =>
    allIdsOf(bot).filter(id => {
      if (id === focused && workspace) {
        return workspace === botWorkspaceOwnerKey(bot)
      }

      if (opened && (opened.openedSessionId === id || opened.openedRegistryId === id)) {
        return opened.key === botRosterKey(bot)
      }

      if (id === focused && owner) {
        return owner === agentSidebarKey(inboxBotOwner(bot))
      }

      // A bare status id is not evidence for either of two machines exposing the same id.
      return !roster.some(other => other !== bot && botChatIds(other, null).includes(id))
    })

  return { allIdsOf, focused, idsOf }
}

/** A profile can have many work threads. Only the canonical chat lights its shortcut. */
export function useInboxBotChat(bot: RosterRow) {
  const { focused, idsOf } = useInboxBotIdentity()
  const ids = idsOf(bot)
  const selected = Boolean(focused && ids.includes(focused))
  const owner = inboxBotOwner(bot)
  const dot = useStoreSelector($sessionRowDot, select =>
    ids.reduce<SessionDotState>((best, id) => {
      const state = select({ id, connection_id: owner.connectionId ?? undefined, profile: owner.profile }) ?? 'idle'
      return sessionStatusRank(state) < sessionStatusRank(best) ? state : best
    }, 'idle')
  )

  return { dot, ids, selected }
}

function usePinStatus(bot: RosterRow, ids: string[], dot: SessionDotState) {
  const { t } = useI18n()
  const attention = useStoreSelector($botAttention, byKey => byKey[botSelectionKey(bot)] ?? byKey[botRosterKey(bot)])
  const { connectionId, profile } = inboxBotOwner(bot)
  const failed = useStoreSelector($failedTurnAtBySession, failures =>
    ids.some(id => {
      const key = sessionOwnerKey({ connection_id: connectionId || 'local', id, profile })
      return (failures[key] ?? failures[id]) !== undefined
    })
  )
  const state = sessionStatusBucket(dot)

  if (dot === 'interrupted') {
    return { label: 'Interrupted', tone: 'attention' }
  }

  if (state === 'needs-input') {
    return { label: t.sidebar.row.needsInput, tone: 'attention' }
  }

  if (attention || failed) {
    return { label: botAttentionHint(attention?.reason ?? ''), tone: 'failed' }
  }

  if (state === 'working') {
    return { label: t.sidebar.filter.working, tone: 'working' }
  }

  return state === 'unread' ? { label: t.sidebar.filter.unread, tone: 'unread' } : null
}

function ProfilePin({ name, profile: { bot, label } }: { name: string; profile: InboxProfile }) {
  const { dot, ids, selected } = useInboxBotChat(bot)
  const pending = useStoreSelector($pendingBotOpen, open => open?.key === botRosterKey(bot))
  const status = usePinStatus(bot, ids, dot)
  const hint = pending ? botsText().bot.openingChat : status?.label
  const revealRef = useRevealWhenSelected<HTMLButtonElement>(selected)

  return (
    <Tip label={`${name} · ${hint ?? botsText().bot.openBotChat}`}>
      <RowButton
        aria-busy={pending || undefined}
        aria-current={selected ? 'page' : undefined}
        aria-description={hint}
        className="portal-inbox-pin"
        disabled={pending}
        onClick={() => void openRosterBot(bot, { label })}
        ref={revealRef}
      >
        <span className="portal-inbox-pin-avatar">
          <AgentOrb connectionId={bot.connectionId} profile={bot.name} size={48} />
          {status && <span aria-hidden className="portal-inbox-pin-dot" data-tone={status.tone} />}
        </span>
        <span className="truncate">{name}</span>
      </RowButton>
    </Tip>
  )
}
