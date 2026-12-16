import type { AppendMessage, ThreadMessage } from '@assistant-ui/react'
import { useStore } from '@nanostores/react'
import { atom, computed } from 'nanostores'
import { memo, useEffect, useMemo, useRef, useState } from 'react'

import { Thread } from '@/components/assistant-ui/thread'
import { CenteredThreadSpinner } from '@/components/assistant-ui/thread/status'
import { useDelayedLoading } from '@/components/assistant-ui/thread/use-delayed-loading'
import {
  hiddenPaneProps,
  PaneLifecycleContext,
  PaneVisibleContext,
  usePaneVisible
} from '@/components/pane-shell/pane-visibility'
import type { HermesGateway } from '@/hermes'
import type { ChatMessage } from '@/lib/chat-messages'
import { useStoreSelector } from '@/lib/use-session-slice'
import {
  $activeSessionId,
  $awaitingResponse,
  $busy,
  $connection,
  $currentCwd,
  $currentFastMode,
  $currentModel,
  $currentProvider,
  $currentReasoningEffort,
  $currentReasoningEffortWire,
  $currentServiceTier,
  $messages,
  $selectedStoredSessionId,
  $turnStartedAt
} from '@/store/session'
import { $removedSessionIds } from '@/store/session-removal'
import { $sessionStates, $sessionTiles } from '@/store/session-states'

import { ScrollToBottomButton } from './scroll-to-bottom-button'
import { reasoningEffortPending, type SessionView, SessionViewProvider } from './session-view'
import { lastVisibleMessageIsUser, routedSessionIsLoading, threadLoadingState } from './thread-loading'

/** Maximum recently visited primary chats kept mounted in DOM for instant 0-remount switching. */
export const KEEP_ALIVE_THREAD_POOL_LIMIT = 6

const NO_MESSAGES: ChatMessage[] = []
const NO_RUNNING: ReadonlySet<string> = new Set()

/** Stored ids of chats with a turn in flight, as one stable string (subscribers re-render only
 *  when the set changes, not on every streamed delta). */
function runningStoredIdsKey(states: ReturnType<typeof $sessionStates.get>): string {
  const ids: string[] = []

  for (const state of Object.values(states)) {
    if (state?.storedSessionId && (state.busy || state.awaitingResponse)) {
      ids.push(state.storedSessionId)
    }
  }

  return ids.sort().join('\n')
}

/** Move `sessionId` to MRU end and evict the oldest entries beyond `limit`. Chats in `running`
 *  (a turn in flight) are never evicted and do not count toward the limit, so switching back to
 *  a working chat is always a reveal, never a remount. */
export function touchKeepAlivePool(
  pool: readonly string[],
  sessionId: string | null | undefined,
  limit = KEEP_ALIVE_THREAD_POOL_LIMIT,
  running: ReadonlySet<string> = NO_RUNNING
): string[] {
  if (!sessionId) {
    return pool as string[]
  }

  const idle = (ids: readonly string[]) => ids.filter(id => !running.has(id) || id === sessionId).length

  if (pool.at(-1) === sessionId && idle(pool) <= limit) {
    return pool as string[]
  }

  const next = pool.filter(id => id !== sessionId)
  next.push(sessionId)

  let excess = idle(next) - limit

  return excess > 0 ? next.filter(id => running.has(id) || id === sessionId || excess-- <= 0) : next
}

/** The order slots render in: first-seen, not LRU. Reordering keyed siblings makes React move a
 *  whole transcript's DOM (insertBefore), which detaches and re-attaches its layout tree on every
 *  switch; hidden slots are out of flow, so DOM order changes nothing on screen. */
export function stableKeepAliveSlots(previous: readonly string[], pool: readonly string[]): string[] {
  const kept = previous.filter(id => pool.includes(id))
  const added = pool.filter(id => !kept.includes(id))

  return added.length === 0 && kept.length === previous.length ? (previous as string[]) : [...kept, ...added]
}

/** Drop deleted, archived, or tile-promoted sessions so a pooled thread never duplicates or leaks. */
export function pruneKeepAlivePool(
  pool: readonly string[],
  removedIds: ReadonlySet<string>,
  tiledIds: ReadonlySet<string>
): string[] {
  const next = pool.filter(id => !removedIds.has(id) && !tiledIds.has(id))

  return next.length === pool.length ? (pool as string[]) : next
}

/** Build a per-session SessionView for a kept-alive primary slot.
 *  Reads its own slice of `$sessionStates` so switching to another chat never wipes its DOM.
 *  Falls back to the global provisional `$messages` ONLY while this session is selected and cold. */
function buildPrimaryPoolSlotView(storedSessionId: string): SessionView {
  const $runtimeId = computed([$activeSessionId, $sessionStates], (activeRuntimeId, states) => {
    if (activeRuntimeId && states[activeRuntimeId]?.storedSessionId === storedSessionId) {
      return activeRuntimeId
    }

    for (const [runtimeId, state] of Object.entries(states)) {
      if (state?.storedSessionId === storedSessionId) {
        return runtimeId
      }
    }

    return null
  })

  const $state = computed([$runtimeId, $sessionStates], (runtimeId, states) =>
    runtimeId ? states[runtimeId] : undefined
  )

  const $slotMessages = computed([$state, $messages, $selectedStoredSessionId], (state, provisional, selected) =>
    state ? state.messages : selected === storedSessionId ? provisional : NO_MESSAGES
  )

  const $storedId = atom<string | null>(storedSessionId)

  return {
    kind: 'primary',
    $awaitingResponse: computed([$state, $awaitingResponse, $selectedStoredSessionId], (state, draft, selected) =>
      state ? state.awaitingResponse : selected === storedSessionId ? draft : false
    ),
    $busy: computed([$state, $busy, $selectedStoredSessionId], (state, draft, selected) =>
      state ? state.busy : selected === storedSessionId ? false : draft
    ),
    $cwd: computed([$state, $currentCwd], (state, draft) => state?.cwd ?? draft),
    $fast: computed([$state, $currentFastMode], (state, draft) => state?.fast ?? draft),
    $serviceTier: computed([$state, $currentServiceTier], (state, draft) => state?.serviceTier ?? draft),
    $lastVisibleIsUser: computed($slotMessages, lastVisibleMessageIsUser),
    $messages: $slotMessages,
    $messagesEmpty: computed($slotMessages, msgs => msgs.length === 0),
    $model: computed([$state, $currentModel], (state, draft) => state?.model ?? draft),
    $provider: computed([$state, $currentProvider], (state, draft) => state?.provider ?? draft),
    $reasoningEffort: computed([$state, $currentReasoningEffort], (state, draft) => state?.reasoningEffort ?? draft),
    $reasoningEffortPending: computed($state, state => (state ? reasoningEffortPending(state) : true)),
    $reasoningEffortWire: computed(
      [$state, $currentReasoningEffortWire],
      (state, draft) => state?.reasoningEffortWire ?? draft
    ),
    $runtimeId,
    $storedId,
    $transcriptStoredId: computed($state, state => state?.storedSessionId ?? null),
    $turnStartedAt: computed([$state, $turnStartedAt], (state, draft) => (state ? state.turnStartedAt : draft))
  }
}

export interface KeepAliveRuntimeBoundaryProps {
  busy: boolean
  children: React.ReactNode
  onCancel: () => Promise<void> | void
  onEdit: (message: AppendMessage) => Promise<void>
  onReload: (parentId: string | null) => Promise<void>
  onThreadMessagesChange: (messages: readonly ThreadMessage[]) => void
  routeOwner?: null | { connectionId: string; profile: string }
  suppressMessages: boolean
}

export interface PrimaryKeepAliveThreadPoolProps {
  Boundary: React.ComponentType<KeepAliveRuntimeBoundaryProps>
  activeStoredSessionId: string | null
  activeGatewayProfile: string
  gateway: HermesGateway | null
  haltRun: () => Promise<void> | void
  modelOptionsProfile?: string
  onBranchInNewChat?: (messageId: string) => void
  onDismissError?: (messageId: string) => void
  onEdit: (message: AppendMessage) => Promise<void>
  onReload: (parentId: string | null) => Promise<void>
  onRestoreToMessage?: (messageId: string, target?: { text?: string; userOrdinal?: number | null }) => Promise<void>
  onThreadMessagesChange: (messages: readonly ThreadMessage[]) => void
  resumeExhausted: boolean
  routeOwner?: null | { connectionId: string; profile: string }
  routedHasHistory: boolean
  showChatBar: boolean
}

function PendingTranscript() {
  return useDelayedLoading(true) ? <CenteredThreadSpinner /> : null
}

const KeepAliveSlot = memo(function KeepAliveSlot({
  Boundary,
  active,
  activeGatewayProfile,
  callbacksRef,
  gateway,
  modelOptionsProfile,
  parentVisible,
  resumeExhausted,
  routeOwnerConnectionId,
  routeOwnerProfile,
  routedHasHistory,
  showChatBar,
  storedSessionId
}: {
  Boundary: React.ComponentType<KeepAliveRuntimeBoundaryProps>
  active: boolean
  activeGatewayProfile: string
  callbacksRef: React.RefObject<
    Pick<
      PrimaryKeepAliveThreadPoolProps,
      | 'haltRun'
      | 'onBranchInNewChat'
      | 'onDismissError'
      | 'onEdit'
      | 'onReload'
      | 'onRestoreToMessage'
      | 'onThreadMessagesChange'
    >
  >
  gateway: HermesGateway | null
  modelOptionsProfile?: string
  parentVisible: boolean
  resumeExhausted: boolean
  routeOwnerConnectionId?: string
  routeOwnerProfile?: string
  routedHasHistory: boolean
  showChatBar: boolean
  storedSessionId: string
}) {
  const view = useMemo(() => buildPrimaryPoolSlotView(storedSessionId), [storedSessionId])
  const runtimeId = useStore(view.$runtimeId)
  const busy = useStore(view.$busy)
  const awaitingResponse = useStore(view.$awaitingResponse)
  const messagesEmpty = useStore(view.$messagesEmpty)
  const lastVisibleIsUser = useStore(view.$lastVisibleIsUser)
  const cwd = useStore(view.$cwd)

  const stableHandlers = useMemo(
    () => ({
      haltRun: () => callbacksRef.current.haltRun(),
      onBranchInNewChat: (id: string) => callbacksRef.current.onBranchInNewChat?.(id),
      onDismissError: (id: string) => callbacksRef.current.onDismissError?.(id),
      onEdit: (msg: AppendMessage) => callbacksRef.current.onEdit(msg),
      onReload: (parentId: string | null) => callbacksRef.current.onReload(parentId),
      onRestoreToMessage: (id: string, target?: { text?: string; userOrdinal?: number | null }) =>
        callbacksRef.current.onRestoreToMessage?.(id, target),
      onThreadMessagesChange: (msgs: readonly ThreadMessage[]) => callbacksRef.current.onThreadMessagesChange(msgs)
    }),
    [callbacksRef]
  )

  const routeOwner = useMemo(
    () =>
      active && routeOwnerProfile
        ? { connectionId: routeOwnerConnectionId ?? '', profile: routeOwnerProfile }
        : undefined,
    [active, routeOwnerConnectionId, routeOwnerProfile]
  )

  const visible = active && parentVisible
  const loadingSession = active
    ? routedSessionIsLoading({
        activeSessionId: runtimeId,
        knownHistory: routedHasHistory,
        messagesEmpty,
        resumeExhausted,
        routeSessionMismatch: false,
        routedSessionView: true
      })
    : false

  // Start with content, not an empty repository. Leaving before session.resume
  // binds clears the provisional store; keep the hidden reader mounted but
  // still require the returning session's own messages before revealing it.
  const [hasPainted, setHasPainted] = useState(!messagesEmpty)
  if (!hasPainted && !messagesEmpty) {
    setHasPainted(true)
  }
  if (!runtimeId && messagesEmpty && (active ? loadingSession : !hasPainted)) {
    return visible ? <PendingTranscript /> : null
  }

  const threadLoading = threadLoadingState(loadingSession, busy, awaitingResponse, lastVisibleIsUser)

  return (
    <div
      {...hiddenPaneProps(!visible)}
      aria-hidden={!visible || undefined}
      className={
        active
          ? 'relative flex h-full min-h-0 w-full flex-1 flex-col'
          : // content-visibility:hidden skips style/layout/paint of the hidden thread while keeping
            // its rendering state (scroll offset, laid-out rows), so a reveal is a flip and every
            // forced layout elsewhere stops paying for up to five off-screen transcripts.
            'pointer-events-none invisible absolute inset-0 z-0 flex flex-col [content-visibility:hidden]'
      }
      data-keep-alive-thread={storedSessionId}
      inert={!visible || undefined}
    >
      {/* Keep lifecycle='visible' inside the bounded 6-slot LRU pool so hiding a slot
          freezes subscriptions (PaneVisibleContext=false) without clamping/unmounting turns. */}
      <PaneLifecycleContext value="visible">
        <PaneVisibleContext value={visible}>
          <SessionViewProvider value={view}>
            <Boundary
              busy={busy}
              onCancel={stableHandlers.haltRun}
              onEdit={stableHandlers.onEdit}
              onReload={stableHandlers.onReload}
              onThreadMessagesChange={stableHandlers.onThreadMessagesChange}
              routeOwner={routeOwner}
              suppressMessages={false}
            >
              <Thread
                clampToComposer={showChatBar}
                cwd={cwd}
                gateway={gateway}
                loading={threadLoading}
                onBranchInNewChat={
                  callbacksRef.current.onBranchInNewChat ? stableHandlers.onBranchInNewChat : undefined
                }
                onCancel={stableHandlers.haltRun}
                onDismissError={callbacksRef.current.onDismissError ? stableHandlers.onDismissError : undefined}
                onRestoreToMessage={
                  callbacksRef.current.onRestoreToMessage ? stableHandlers.onRestoreToMessage : undefined
                }
                onRetryFailedTurn={stableHandlers.onReload}
                scrollProfile={modelOptionsProfile || activeGatewayProfile}
                sessionId={runtimeId}
                sessionKey={storedSessionId}
              />
              {showChatBar && active && <ScrollToBottomButton sessionId={runtimeId} />}
            </Boundary>
          </SessionViewProvider>
        </PaneVisibleContext>
      </PaneLifecycleContext>
    </div>
  )
})

/** Keeps the last N visited primary chats mounted so switching back is a CSS visibility flip
 *  (zero React unmount/remount, zero markdown re-parse, exact scrollTop preserved). */
export function PrimaryKeepAliveThreadPool(props: PrimaryKeepAliveThreadPoolProps) {
  const parentVisible = usePaneVisible()
  const removedIds = useStore($removedSessionIds)
  const tiles = useStore($sessionTiles)
  const connectionKey = useStoreSelector($connection, conn => `${conn?.mode ?? 'local'}:${conn?.connectionId ?? ''}`)

  const callbacksRef = useRef({
    haltRun: props.haltRun,
    onBranchInNewChat: props.onBranchInNewChat,
    onDismissError: props.onDismissError,
    onEdit: props.onEdit,
    onReload: props.onReload,
    onRestoreToMessage: props.onRestoreToMessage,
    onThreadMessagesChange: props.onThreadMessagesChange
  })
  callbacksRef.current = {
    haltRun: props.haltRun,
    onBranchInNewChat: props.onBranchInNewChat,
    onDismissError: props.onDismissError,
    onEdit: props.onEdit,
    onReload: props.onReload,
    onRestoreToMessage: props.onRestoreToMessage,
    onThreadMessagesChange: props.onThreadMessagesChange
  }

  const [pool, setPool] = useState<string[]>(() => (props.activeStoredSessionId ? [props.activeStoredSessionId] : []))
  const prevConnectionRef = useRef(connectionKey)

  // Clear pool on connection swap so remote/local sessions with identical IDs never cross-mount.
  if (prevConnectionRef.current !== connectionKey) {
    prevConnectionRef.current = connectionKey

    if (pool.length > 0) {
      setPool(props.activeStoredSessionId ? [props.activeStoredSessionId] : [])
    }
  }

  // Promote the active routed session synchronously during render so Frame 0 already renders its slot.
  const tiledSet = useMemo(() => new Set(tiles.map(t => t.storedSessionId)), [tiles])
  const pruned = useMemo(() => pruneKeepAlivePool(pool, removedIds, tiledSet), [pool, removedIds, tiledSet])
  const runningKey = useStoreSelector($sessionStates, runningStoredIdsKey)
  const running = useMemo(() => new Set(runningKey ? runningKey.split('\n') : []), [runningKey])
  const nextPool = useMemo(() => {
    const active = props.activeStoredSessionId
    if (!active || removedIds.has(active) || tiledSet.has(active)) {
      return pruned
    }

    return touchKeepAlivePool(pruned, active, KEEP_ALIVE_THREAD_POOL_LIMIT, running)
  }, [pruned, props.activeStoredSessionId, removedIds, running, tiledSet])

  const [slotList, setSlotList] = useState<string[]>(pool)
  const slots = useMemo(() => stableKeepAliveSlots(slotList, nextPool), [slotList, nextPool])

  useEffect(() => {
    if (nextPool !== pool) {
      setPool(nextPool)
    }

    if (slots !== slotList) {
      setSlotList(slots)
    }
  }, [nextPool, pool, slotList, slots])

  return (
    <>
      {slots.map(storedSessionId => {
        const isActive = storedSessionId === props.activeStoredSessionId

        return (
          <KeepAliveSlot
            active={isActive}
            activeGatewayProfile={props.activeGatewayProfile}
            Boundary={props.Boundary}
            callbacksRef={callbacksRef}
            gateway={props.gateway}
            key={storedSessionId}
            modelOptionsProfile={props.modelOptionsProfile}
            parentVisible={parentVisible}
            resumeExhausted={isActive ? props.resumeExhausted : false}
            routedHasHistory={isActive ? props.routedHasHistory : false}
            routeOwnerConnectionId={isActive ? props.routeOwner?.connectionId : undefined}
            routeOwnerProfile={isActive ? props.routeOwner?.profile : undefined}
            showChatBar={props.showChatBar}
            storedSessionId={storedSessionId}
          />
        )
      })}
    </>
  )
}
