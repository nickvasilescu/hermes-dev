import { useStore } from '@nanostores/react'
import {
  type ComponentProps,
  memo,
  type ReactNode,
  type RefObject,
  useEffect,
  useLayoutEffect,
  useRef,
  useState
} from 'react'

import { T3Section } from '@/app/fork/work-threads/t3-inbox'
import { noteActiveTreeGroup, revealTreePane } from '@/components/pane-shell/tree/store'
import { AgentMark } from '@/components/ui/agent-mark'
import { Button } from '@/components/ui/button'
import { SearchField } from '@/components/ui/search-field'
import { Tip } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { useI18n } from '@/i18n'
import { sessionTitle } from '@/lib/chat-runtime'
import { pathLeaf } from '@/lib/display-path'
import { Layers3, MessageSquareText, PencilLine, X } from '@/lib/icons'
import { INBOX_JUMP_COUNT } from '@/lib/keybinds/actions'
import { isMacPlatform } from '@/lib/platform'
import { messagingSessionSource, sessionSourceLabel } from '@/lib/session-source'
import { coarseElapsed } from '@/lib/time'
import { useStoreSelector } from '@/lib/use-session-slice'
import { openRosterBot } from '@/plugins/hermes-bots/roster-actions'
import type { RosterRow } from '@/plugins/hermes-bots/types'
import { $compareChatModels, compareModelFor, withCompareModel } from '@/store/compare-models'
import type { DraftCard } from '@/store/draft-cards'
import type { InboxItem } from '@/store/inbox'
import { $inboxJumpHints, setInboxJumpTargets, watchInboxJumpHints } from '@/store/inbox-jump'
import { SESSION_SEARCH_FOCUS_EVENT } from '@/store/layout'
import { $pendingNewChats, type PendingNewChat } from '@/store/pending-new-chats'
import { $portalInboxView } from '@/store/portal-inbox-view'
import { defaultAgentDisplayName } from '@/store/profile'
import { $projectTree, projectNameForCwd } from '@/store/projects'
import { $selectedStoredSessionId } from '@/store/session'
import { type SessionDotState, showsRunningArc } from '@/store/session-dot-state'
import { $focusedStoredSessionId } from '@/store/session-focus'
import { matchesOpenSessionOwner } from '@/store/session-live-source'
import { sessionOwnerRouteFromRow } from '@/store/session-request-router'
import { $sessionRowDot } from '@/store/session-row-dot'
import type { SessionTriageState } from '@/store/session-triage'
import { $renamedBranches, rowBranch } from '@/store/worktree-branch-names'

import { SessionContextMenu } from '../session-actions-menu'
import { sessionMenuExtras } from '../session-menu-extras'
import { cancelHoverPrefetch, prefetchSessionOnIntent, scheduleHoverPrefetch } from '../session-prefetch'
import { SessionRowTriage, type SessionTriageControls } from '../session-row-triage'
import { sessionOwnerKey, sessionRowKey, useAmbientOwnerConnectionId } from '../simplified-session-identity'
import type { SimplifiedSessionList } from '../simplified-session-list'

import { PortalFilterMenu } from './portal-filter-menu'
import { type AdvanceCard, useInboxAdvance } from './portal-inbox-advance'
import {
  CronResultCard,
  openCronResult,
  settleCronResult,
  useCronInboxEntries,
  withCronSettle
} from './portal-inbox-cron'
import { DraftCardContextMenu } from './portal-inbox-draft-menu'
import { discardDraft, reopenDraft, useInboxDrafts } from './portal-inbox-drafts'
import { type InboxCardDrag, useInboxOrder } from './portal-inbox-order'
import { InboxPeek, InboxPeekTrigger } from './portal-inbox-peek'
import {
  botChatIds,
  inboxBotOwner,
  InboxPinMenu,
  InboxProfilePins,
  useInboxBotChat,
  useInboxBotIdentity,
  useInboxProfiles
} from './portal-inbox-pins'
import { InboxCardDetail, useInboxPullRequests } from './portal-inbox-pr'
import { useRevealWhenSelected } from './portal-reveal'
import { PortalTriageShelves } from './portal-triage-shelves'

/**
 * The Inbox view (after T3 Code's sidebar): one quiet card per chat that is still yours to deal
 * with, newest first and anything that needs you on top, then nothing, then Snoozed / Settled at
 * the foot. No machine, agent or section chrome: a chat names its agent on its own first line, and
 * an agent with nothing open simply is not there. Scheduled-job results land here as cards too
 * (portal-inbox-cron.tsx). The Agents view is one click away.
 */

type ListProps = Omit<ComponentProps<typeof SimplifiedSessionList>, 'sessions' | 'showAgent' | 'onReorder' | 'cap'>

function useAge() {
  const { t } = useI18n()
  const [now, setNow] = useState(Date.now)

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000)

    return () => window.clearInterval(timer)
  }, [])

  return (seconds: number) => {
    const { unit, value } = coarseElapsed(Math.max(0, now - seconds * 1000))
    const units = { day: t.sidebar.row.ageDay, hour: t.sidebar.row.ageHour, minute: t.sidebar.row.ageMin }

    return unit === 'second' ? t.sidebar.row.ageNow : `${value}${units[unit]}`
  }
}

/** What the card's corner says instead of an age while the chat is live. */
export function liveStatus(dot: SessionDotState | undefined): null | { label: string; tone: string } {
  if (dot === 'interrupted') {
    return { label: 'Interrupted', tone: 'attention' }
  }

  if (dot === 'needs-input') {
    return { label: 'Needs you', tone: 'attention' }
  }

  // A turn that ended on a background job (a dev server, a long build) is not the agent working.
  if (dot === 'background') {
    return { label: 'Background job', tone: 'working' }
  }

  if (dot && showsRunningArc(dot)) {
    return { label: 'Working', tone: 'working' }
  }

  return dot === 'unread' ? { label: 'New', tone: 'unread' } : null
}

/** Who works on a card and where, read as a path the way T3 heads a thread: `agent / project`. */
export interface InboxCardOwner {
  agent: string
  /** Empty when the chat works in a plain folder (home): there is no project to name. */
  project: string
}

export function inboxCardOwner(
  row: Pick<SessionInfo, 'git_repo_root' | 'profile'>,
  projectName: null | string
): InboxCardOwner {
  // A real project, else the git repo the chat works in; a plain folder (home) names no project.
  const project = projectName || (row.git_repo_root ? pathLeaf(row.git_repo_root) : '')

  return { agent: defaultAgentDisplayName(row.profile || 'default'), project }
}

/** The named project owning a folder. A selector: the tree lands after the first cards paint and
 *  churns with every session update, and only a card whose name changes should repaint. */
function useProjectName(cwd: null | string | undefined): null | string {
  return useStoreSelector($projectTree, () => projectNameForCwd(cwd || ''))
}

/** The card's top line: the agent, then ` / project` when the chat works in one. */
function InboxOwner({ owner }: { owner: InboxCardOwner }) {
  return (
    <span className="portal-inbox-agent" title={owner.project ? `${owner.agent} / ${owner.project}` : owner.agent}>
      {owner.agent}
      {owner.project && (
        <>
          <span aria-hidden className="portal-inbox-owner-sep">
            /
          </span>
          <span className="portal-inbox-project">{owner.project}</span>
        </>
      )}
    </span>
  )
}

/** A card's triage controls: the state it shows arrives as props (so the card repaints when it
 *  changes), and every action goes to the list's latest controls. */
function cardTriage(
  state: SessionTriageState,
  snoozedUntil: number | undefined,
  live: RefObject<ListProps>
): SessionTriageControls {
  return {
    settle: row => live.current.triage?.settle(row),
    snooze: (row, until) => live.current.triage?.snooze(row, until),
    snoozedUntilOf: () => snoozedUntil,
    stateOf: () => state,
    unsettle: row => live.current.triage?.unsettle(row),
    unsnooze: row => live.current.triage?.unsnooze(row)
  }
}

interface InboxCardProps {
  drag?: InboxCardDrag
  hasTriage: boolean
  jump: number
  /** The list's latest props, read when a handler runs: it is rebuilt on every list render. */
  live: RefObject<ListProps>
  pinned: boolean
  row: SessionInfo
  selected: boolean
  snoozedUntil: number | undefined
  triageState: SessionTriageState
}

/** Memoized on what it shows: a chat switch changes the list's props (the selected chat), and
 *  every card used to repaint its menus, peek, rename dialog and triage buttons for it. */
const InboxCard = memo(function InboxCard({
  drag,
  hasTriage,
  jump,
  live,
  pinned,
  row,
  selected,
  snoozedUntil,
  triageState
}: InboxCardProps) {
  const dot = useStoreSelector($sessionRowDot, select => select(row))
  const projectName = useProjectName(row.cwd)
  const renamed = useStore($renamedBranches)
  const comparedOn = useStore($compareChatModels)
  const age = useAge()
  const title = sessionTitle(row)
  const key = sessionRowKey(row)
  const status = liveStatus(dot)
  const platform = messagingSessionSource(row.source)
  const branchOrPreview = rowBranch(row, renamed) || (platform ? sessionSourceLabel(row.source) : row.preview) || ''
  // A chat from a comparison names its model: the chats of one comparison share their prompt.
  const detail = withCompareModel(compareModelFor(comparedOn, row), branchOrPreview)
  // The chat on screen scrolls its card into view (⌘1…9, Settle's advance, a chat opened elsewhere).
  const revealRef = useRevealWhenSelected<HTMLDivElement>(selected)
  const open = () => live.current.onResumeSession(row.id, row)
  const triage = hasTriage ? cardTriage(triageState, snoozedUntil, live) : undefined

  const actions = {
    archived: Boolean(row.archived),
    onArchive: () => live.current.onArchiveSession(row.id, row),
    onBranch: () => live.current.onBranchSession(row.id, row.profile, row),
    onDelete: () => live.current.onDeleteSession(row.id, row),
    onPin: () => live.current.onUpdate(row, 'pinned', !pinned),
    onToggleUnread: () => live.current.onUpdate(row, 'unread', row.unread !== true),
    ownerRoute: sessionOwnerRouteFromRow(row),
    pinned,
    profile: row.profile,
    sessionId: row.id,
    title,
    unread: row.unread === true,
    ...sessionMenuExtras({ dot, open, row, triage })
  }

  return (
    <InboxPeek row={row} title={title}>
      <SessionContextMenu {...actions}>
        <InboxPeekTrigger>
          <div
            aria-current={selected ? 'page' : undefined}
            className="portal-inbox-card"
            data-session-key={key}
            data-status={status?.tone}
            onClick={open}
            onMouseEnter={() => scheduleHoverPrefetch(row)}
            onMouseLeave={cancelHoverPrefetch}
            onPointerDown={event => {
              if (event.button === 0) {
                prefetchSessionOnIntent(row)
              }
            }}
            ref={revealRef}
            {...drag}
          >
            <div className="portal-inbox-meta">
              <AgentMark
                connectionId={row.connection_id}
                fallback={null}
                profile={row.profile || 'default'}
                size={16}
              />
              <InboxOwner owner={inboxCardOwner(row, projectName)} />
              <InboxCorner jump={jump} status={status} text={age(row.last_active || row.started_at)} />
            </div>
            <button aria-label={title} className="portal-inbox-title" type="button">
              {title}
            </button>
            <InboxCardDetail detail={detail} row={row} />
            <SessionRowTriage controls={triage} row={row} title={title} />
          </div>
        </InboxPeekTrigger>
      </SessionContextMenu>
    </InboxPeek>
  )
})

/** A new chat you typed into and left unsent (after T3's draft rows): it opens again with its
 *  words, and its × throws them away. The open draft has no ×; emptying the composer does that. */
function InboxDraftCard({ card, jump }: { card: DraftCard; jump: number }) {
  const owner = card.meta?.owner
  const profile = owner?.targetProfile || owner?.profile || 'default'
  const projectName = useProjectName(card.meta?.cwd)
  const where = card.meta ? inboxCardOwner({ profile }, projectName) : null
  const revealRef = useRevealWhenSelected<HTMLDivElement>(card.open)

  return (
    <DraftCardContextMenu card={card}>
      <div
        aria-current={card.open ? 'page' : undefined}
        className="portal-inbox-card"
        data-slot="inbox-draft"
        onClick={() => reopenDraft(card)}
        ref={revealRef}
      >
        <div className="portal-inbox-meta">
          <AgentMark connectionId={owner?.connectionId ?? null} fallback={null} profile={profile} size={16} />
          {where ? <InboxOwner owner={where} /> : <span className="portal-inbox-agent">New chat</span>}
          <InboxCorner jump={jump} status={{ label: 'Draft', tone: 'draft' }} text="" />
        </div>
        <button aria-label={`Draft: ${card.title || 'New chat'}`} className="portal-inbox-title" type="button">
          <PencilLine aria-hidden className="portal-inbox-draft-pen" />
          {card.title || 'New chat'}
        </button>
        {!card.open && (
          <div className="portal-row-triage" onClick={event => event.stopPropagation()}>
            <Tip label="Discard draft">
              <Button
                aria-label={`Discard draft: ${card.title}`}
                className="portal-row-triage-button"
                onClick={() => discardDraft(card)}
                size="icon-xs"
                variant="ghost"
              >
                <X aria-hidden />
              </Button>
            </Tip>
          </div>
        )}
      </div>
    </DraftCardContextMenu>
  )
}

/** A chat between Send and its row (store/pending-new-chats.ts): its words, its agent and folder,
 *  and what it is waiting on, in the spot the chat will take. It is the new chat on screen. */
function InboxPendingCard({ chat }: { chat: PendingNewChat }) {
  const profile = chat.owner.targetProfile || chat.owner.profile || 'default'
  const onScreen = useStore($selectedStoredSessionId) === null
  const projectName = useProjectName(chat.cwd)

  return (
    <div
      aria-busy
      aria-current={onScreen ? 'page' : undefined}
      className="portal-inbox-card"
      data-slot="inbox-pending"
      onClick={() => {
        revealTreePane('workspace')
        noteActiveTreeGroup(null)
      }}
    >
      <div className="portal-inbox-meta">
        <AgentMark connectionId={chat.owner.connectionId} fallback={null} profile={profile} size={16} />
        <InboxOwner owner={inboxCardOwner({ profile }, projectName)} />
        <InboxCorner jump={Number.POSITIVE_INFINITY} status={{ label: 'Starting…', tone: 'working' }} text="" />
      </div>
      <button aria-label={`Starting: ${chat.title || 'New chat'}`} className="portal-inbox-title" type="button">
        {chat.title || 'New chat'}
      </button>
      {chat.phase === 'worktree' && <div className="portal-inbox-detail">Creating a worktree…</div>}
    </div>
  )
}

/** An agent's ongoing Bot Chat. Bot Mode keeps it out of the chat list (it is the agent card's own
 *  chat in the Agents view), so the Inbox lists it itself or it would be unreachable here. */
interface BotChatItem {
  bot: RosterRow
  id: string
  lastActive: number
  /** The chat as a list row, so it settles, snoozes and shelves like any other chat. */
  row: SessionInfo
}

export function botChatItems(
  roster: readonly RosterRow[],
  idsOf: (bot: RosterRow) => string[] = bot => botChatIds(bot, null)
): BotChatItem[] {
  return roster.flatMap(bot => {
    const chat = bot.canonical_session ?? {}
    const [id] = idsOf(bot)

    if (bot.ghost || !id) {
      return []
    }

    const { connectionId, profile } = inboxBotOwner(bot)
    const lastActive = chat.last_active ?? 0
    // Where it lists: when the chat began, never its last message (that would move it on every reply).
    const startedAt = (chat as { started_at?: number }).started_at ?? lastActive

    const row: SessionInfo = {
      connection_id: connectionId || 'local',
      ended_at: null,
      id,
      input_tokens: 0,
      is_active: false,
      last_active: lastActive,
      message_count: 0,
      model: null,
      output_tokens: 0,
      preview: chat.preview ?? null,
      profile,
      source: 'local',
      started_at: startedAt,
      title: chat.title || 'Bot Chat',
      tool_call_count: 0
    }

    return [{ bot, id, lastActive, row }]
  })
}

/** Opening a Bot Chat goes through Bot Mode (its own workspace), from a card or a shelf row. */
function openBotChat(item: BotChatItem) {
  void openRosterBot(item.bot, { label: defaultAgentDisplayName(item.bot.name) })
}

function BotChatCard({
  drag,
  item,
  jump,
  listProps
}: {
  drag?: InboxCardDrag
  item: BotChatItem
  jump: number
  listProps: ListProps
}) {
  const { dot, selected } = useInboxBotChat(item.bot)
  const age = useAge()
  const { bot } = item
  const chat = bot.canonical_session
  const label = defaultAgentDisplayName(bot.name)
  const status = liveStatus(dot)
  const revealRef = useRevealWhenSelected<HTMLDivElement>(selected)
  const title = chat?.title || 'Bot Chat'

  return (
    <InboxPeek row={item.row} title={title}>
      <InboxPeekTrigger>
        <div
          aria-current={selected ? 'page' : undefined}
          className="portal-inbox-card"
          data-slot="inbox-bot-chat"
          data-status={status?.tone}
          onClick={() => openBotChat(item)}
          onMouseEnter={() => scheduleHoverPrefetch(item.row)}
          onMouseLeave={cancelHoverPrefetch}
          onPointerDown={event => {
            if (event.button === 0) {
              prefetchSessionOnIntent(item.row)
            }
          }}
          ref={revealRef}
          {...drag}
        >
          <div className="portal-inbox-meta">
            <AgentMark connectionId={bot.connectionId ?? null} fallback={null} profile={bot.name} size={16} />
            <span className="portal-inbox-agent">{label}</span>
            <InboxCorner jump={jump} status={status} text={age(item.lastActive)} />
          </div>
          <button aria-label={`${label} · ${title}`} className="portal-inbox-title" type="button">
            {title}
          </button>
          {chat?.preview && <div className="portal-inbox-detail">{chat.preview}</div>}
          <SessionRowTriage controls={listProps.triage} row={item.row} title={`${label} · ${title}`} />
        </div>
      </InboxPeekTrigger>
    </InboxPeek>
  )
}

/** The card's top-right corner: its age, what a live chat is doing, or ⌘N while ⌘ is held. */
function InboxCorner({ jump, status, text }: { jump: number; status: ReturnType<typeof liveStatus>; text: string }) {
  const hints = useStore($inboxJumpHints)

  if (hints && jump <= INBOX_JUMP_COUNT) {
    return (
      <kbd className="portal-inbox-jump" data-slot="inbox-jump-hint">
        {isMacPlatform() ? '⌘' : 'Ctrl+'}
        {jump}
      </kbd>
    )
  }

  return (
    <span className="portal-inbox-age" data-tone={status?.tone}>
      {status?.label ?? text}
    </span>
  )
}

/** Registers the cards as shown for ⌘1…⌘9, and the hold-⌘ numbers, while the Inbox is mounted. */
function useInboxJump(openers: ReadonlyArray<() => void>) {
  setInboxJumpTargets(openers)

  useEffect(() => {
    const stop = watchInboxJumpHints()

    return () => {
      stop()
      setInboxJumpTargets(null)
    }
  }, [])
}

/** One Inbox card: a chat, an agent's Bot Chat or a scheduled-job result, keyed and placed the same way. */
interface InboxEntry {
  bot?: BotChatItem
  cron?: InboxItem
  key: string
  row: SessionInfo
  startedAt: number
}

const entryOf = (row: SessionInfo, bot?: BotChatItem): InboxEntry => ({
  bot,
  key: sessionRowKey(row),
  row,
  startedAt: row.started_at
})

/** A result card's corner while its run is unread. */
const NEW_RESULT = { label: 'New', tone: 'unread' }

/** Opens a card: a result through the Routines door, a Bot Chat through Bot Mode, a chat in place. */
function openEntry(entry: InboxEntry, listProps: ListProps) {
  if (entry.cron) {
    openCronResult({ ...entry, cron: entry.cron }, listProps.onResumeSession)
  } else if (entry.bot) {
    openBotChat(entry.bot)
  } else {
    listProps.onResumeSession(entry.row.id, entry.row)
  }
}

/** Chats once each, unsent drafts left out. */
function uniqueRows(rows: SessionInfo[]): SessionInfo[] {
  const seen = new Set<string>()

  return rows.filter(row => {
    const key = sessionRowKey(row)
    const fresh = !seen.has(key) && !row.provisional
    seen.add(key)

    return fresh
  })
}

/** Search, filter, new chat and the view switch: the whole header. */
export function PortalInboxHead({
  onNewChat,
  pending,
  query,
  setQuery
}: {
  onNewChat: () => void
  pending: boolean
  query: string
  setQuery: (query: string) => void
}) {
  const { t } = useI18n()
  const inputRef = useRef<HTMLInputElement>(null)

  // The session-search shortcut and the command palette land in this field.
  useEffect(() => {
    const focus = () => inputRef.current?.focus()
    window.addEventListener(SESSION_SEARCH_FOCUS_EVENT, focus)

    return () => window.removeEventListener(SESSION_SEARCH_FOCUS_EVENT, focus)
  }, [])

  return (
    <div className="portal-inbox-head" data-window-drag="">
      <SearchField
        aria-label={t.sidebar.searchAria}
        containerClassName="portal-inbox-search"
        escapeClears
        inputRef={inputRef}
        loading={pending}
        onChange={setQuery}
        placeholder="Search"
        value={query}
        variant="underline"
      />
      <div className="portal-inbox-actions">
        <InboxPinMenu />
        <PortalFilterMenu />
        <Tip label="Agents view">
          <Button aria-label="Agents view" onClick={() => $portalInboxView.set(false)} size="icon" variant="ghost">
            <Layers3 aria-hidden />
          </Button>
        </Tip>
        <Tip label={t.sidebar.nav['new-session']}>
          <Button aria-label={t.sidebar.nav['new-session']} onClick={onNewChat} size="icon" variant="ghost">
            <PencilLine aria-hidden />
          </Button>
        </Tip>
      </div>
    </div>
  )
}

/** Bot Mode owns canonical chats, even between a first open and the roster refresh. Exclude
 *  their registry and tip from regular work rows by owner, including hidden profiles. */
function useInboxBotRows(searching: boolean) {
  const { profiles, roster } = useInboxProfiles()
  const { allIdsOf, focused, idsOf } = useInboxBotIdentity()
  const ambient = useAmbientOwnerConnectionId()
  const keys = new Set<string>()

  if (!searching) {
    for (const bot of roster) {
      const { connectionId, profile } = inboxBotOwner(bot)

      for (const id of allIdsOf(bot)) {
        keys.add(sessionRowKey({ connection_id: connectionId || 'local', id, profile }))
      }
    }
  }

  const visible = searching ? [] : profiles
  const pins = visible.filter(profile => profile.pinned)
  const focusedPin = focused && pins.some(pin => idsOf(pin.bot).includes(focused)) ? focused : null

  // The jump list still includes work on a different machine with the same id. It must not
  // acquire the pin's highlight, accept its Settle shortcut or close the pin's tab.
  const advanceIds = (entry: InboxEntry) => {
    const ids = entry.bot ? idsOf(entry.bot.bot) : [entry.row.id]

    return ids.filter(id => id !== focusedPin)
  }

  return {
    advanceIds,
    allBots: botChatItems(
      visible.filter(profile => !profile.pinned).map(profile => profile.bot),
      allIdsOf
    ),
    focusedPin,
    pins,
    workRow: (row: SessionInfo) => !keys.size || !keys.has(sessionOwnerKey(row, row.id, ambient))
  }
}

/** The list itself: cards, an all-clear note when there are none, and the shelves at the foot. */
export function PortalInboxList({
  listProps,
  pinned,
  rows,
  searching,
  settled,
  snoozed
}: {
  listProps: ListProps
  pinned: SessionInfo[]
  rows: SessionInfo[]
  searching: boolean
  settled: SessionInfo[]
  snoozed: SessionInfo[]
}) {
  const focused = useStore($focusedStoredSessionId)
  const age = useAge()
  const { advanceIds, allBots, focusedPin, pins, workRow } = useInboxBotRows(searching)
  const activeCardId = focusedPin ? null : listProps.activeSessionId
  const cards = uniqueRows([...pinned, ...rows]).filter(workRow)
  const activeRows = cards.filter(row => row.id === activeCardId)
  const selectedRow = activeRows.find(row => matchesOpenSessionOwner(row) ?? activeRows.length === 1)
  const cron = useCronInboxEntries(searching, cards)
  useInboxPullRequests(cards)
  // Unsent new chats sit above the chats, as T3's drafts do, so ⌘1… reaches them first. A draft
  // whose words were just sent steps aside for its pending card.
  const pending = useStore($pendingNewChats)
  const sentDrafts = new Set(pending.map(chat => chat.draftKey))
  const allDrafts = useInboxDrafts().filter(draft => !sentDrafts.has(draft.key))
  const drafts = searching ? [] : allDrafts

  const stateOf = (item: BotChatItem) => listProps.triage?.stateOf(item.row) ?? null
  const bots = allBots.filter(item => !stateOf(item))
  const shelved = (state: 'settled' | 'snoozed') => allBots.filter(item => stateOf(item) === state).map(item => item.row)

  // Shelf rows open through the list; a Bot Chat's must open through Bot Mode instead.
  const shelfProps: ListProps = {
    ...listProps,
    onResumeSession: (id, row) => {
      const bot = row && allBots.find(item => sessionRowKey(item.row) === sessionRowKey(row))

      return bot ? openBotChat(bot) : listProps.onResumeSession(id, row)
    }
  }

  // Pinned stay on top in their own order; the rest keep their places (portal-inbox-order.tsx).
  const pinnedCards = cards.filter(row => listProps.pinnedIds.has(sessionRowKey(row))).map(row => entryOf(row))
  const unpinned: InboxEntry[] = [
    ...cards.filter(row => !listProps.pinnedIds.has(sessionRowKey(row))).map(row => entryOf(row)),
    ...bots.map(bot => entryOf(bot.row, bot)),
    ...cron
  ]
  const settledRows = [...shelved('settled'), ...settled.filter(workRow)]
  const snoozedRows = [...shelved('snoozed'), ...snoozed.filter(workRow)]
  const shelvedKeys = [...settledRows, ...snoozedRows].map(row => sessionRowKey(row))
  const { dragFor, ordered } = useInboxOrder(unpinned, shelvedKeys, !searching)

  const shown = [...pinnedCards, ...ordered]
  const openerOf = (entry: InboxEntry) => () => openEntry(entry, listProps)
  useInboxJump([...drafts.map(draft => () => reopenDraft(draft)), ...shown.map(openerOf)])

  // Settling or snoozing the chat on screen opens the next card (T3): see portal-inbox-advance.ts.
  const advanceCards = shown.map((entry): AdvanceCard => ({
    bot: Boolean(entry.bot),
    ids: () => advanceIds(entry),
    key: entry.key,
    open: openerOf(entry),
    row: entry.row
  }))
  const advancingTriage = useInboxAdvance(
    advanceCards,
    settledRows.filter(row => row.id !== focusedPin),
    withCronSettle(listProps.triage, cron)
  )
  const cardProps: ListProps = { ...listProps, triage: advancingTriage }
  const live = useRef(cardProps)

  useLayoutEffect(() => {
    live.current = cardProps
  })

  const card = (entry: InboxEntry, drag: InboxCardDrag | undefined, index: number) =>
    entry.cron ? (
      <CronResultCard
        corner={
          <InboxCorner jump={index + 1} status={entry.cron.unread ? NEW_RESULT : null} text={age(entry.startedAt)} />
        }
        drag={drag}
        entry={{ ...entry, cron: entry.cron }}
        key={entry.key}
        onOpen={openerOf(entry)}
        onSettle={() => (advancingTriage ? advancingTriage.settle(entry.row) : settleCronResult(entry.row.id))}
        selected={!focusedPin && entry.row.id === focused}
      />
    ) : entry.bot ? (
      <BotChatCard drag={drag} item={entry.bot} jump={index + 1} key={entry.key} listProps={cardProps} />
    ) : (
      <InboxCard
        drag={drag}
        hasTriage={Boolean(advancingTriage)}
        jump={index + 1}
        key={entry.key}
        live={live}
        pinned={listProps.pinnedIds.has(sessionRowKey(entry.row))}
        row={entry.row}
        selected={entry.row === selectedRow}
        snoozedUntil={advancingTriage?.snoozedUntilOf(entry.row)}
        triageState={advancingTriage?.stateOf(entry.row) ?? null}
      />
    )

  const first = drafts.length + pinnedCards.length
  // Chats being created take the top of the unpinned cards, where their rows will land (newest
  // start first). They are not ⌘-jump targets: each is already the chat on screen.
  const starting = searching ? [] : pending

  let body: ReactNode = [
    ...drafts.map((draft, index) => (
      <InboxDraftCard card={draft} jump={index + 1} key={`draft:${draft.key}`} />
    )),
    ...pinnedCards.map((entry, index) => card(entry, undefined, drafts.length + index)),
    ...starting.map(chat => <InboxPendingCard chat={chat} key={chat.id} />),
    ...ordered.map((entry, index) => card(entry, searching ? undefined : dragFor(entry.key), first + index))
  ]

  if (shown.length + drafts.length + starting.length === 0) {
    body = (
      <div className="portal-inbox-empty" role="status">
        <strong>{searching ? 'No matches' : 'All clear.'}</strong>
        {!searching && <span>Nothing needs you right now.</span>}
      </div>
    )
  }

  return (
    <div className="portal-inbox" data-slot="portal-inbox">
      <InboxProfilePins pins={pins} />
      <div className="portal-inbox-cards">
        {!searching && <T3Section empty={Array.isArray(body) ? null : body} />}
        {(searching || Array.isArray(body)) && body}
      </div>
      <div className="portal-inbox-foot">
        <PortalTriageShelves
          agentLabel={() => null}
          listProps={shelfProps}
          settled={settledRows}
          snoozed={snoozedRows}
        />
      </div>
    </div>
  )
}

/** The Agents view's way back to the Inbox. */
export function PortalInboxViewToggle() {
  return (
    <Tip label="Inbox view">
      <Button
        aria-label="Inbox view"
        className="portal-sidebar-search-toggle"
        onClick={() => $portalInboxView.set(true)}
        size="icon"
        variant="ghost"
      >
        <MessageSquareText aria-hidden />
      </Button>
    </Tip>
  )
}
