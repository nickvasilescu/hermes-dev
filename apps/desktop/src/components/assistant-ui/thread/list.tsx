import { type ThreadPrimitive, useAuiEvent, useAuiState } from '@assistant-ui/react'
import {
  type ComponentProps,
  type CSSProperties,
  type FC,
  memo,
  type ReactNode,
  type RefObject,
  startTransition,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState
} from 'react'
import { type Animation, type GetTargetScrollTop, type ScrollToBottom, useStickToBottom } from 'use-stick-to-bottom'

import { useComposerSurfaceId } from '@/app/chat/composer/scope'
import { usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { useI18n } from '@/i18n'
import { messagePaintWeight } from '@/lib/render-weight'
import { cn } from '@/lib/utils'
import { usePortalShell } from '@/store/shell-variant'
import {
  COMPOSER_CLEARANCE_SLOT,
  getThreadScrollPosition,
  onScrollToBottomRequest,
  onThreadEditClose,
  onThreadEditOpen,
  planThreadScrollRestore,
  publishThreadAtBottom,
  readThreadScrollResizeMetrics,
  resetPublishedThreadScroll,
  saveThreadScrollPosition,
  shouldReapplyFrozenThreadScrollOffset,
  THREAD_SCROLL_BOTTOM,
  type ThreadScrollState,
  threadScrollStateFromMetrics,
  threadScrollStorageKey,
  threadScrollTargetTop
} from '@/store/thread-scroll'
import { isSecondaryWindow } from '@/store/windows'

import { MessageRenderBoundary } from '../message-render-boundary'
import { PendingApprovalStack } from '../tool/approval'

import { BranchForkMarker, spliceBranchForkMarker, useThreadBranchFork } from './fork-marker'
import { threadJumpAnimation } from './jump-scroll'
import { type HiddenScrollSnapshot, isHiddenScrollPreserved } from './keep-alive-scroll'
import { responseMessageRole, ResponseMessages, StandaloneMessage } from './response-group'
import { transcriptIdentitySignature, TranscriptRowKeys, TranscriptRowKeysContext } from './row-keys'
import { holdSessionSwitching } from './session-switching'
import { subscribeToThreadForeground } from './thread-foreground'
import { resolveShowEarlierAction, useTranscriptWindow } from './transcript-window'
import { useMessagesBelow } from './use-messages-below'
import { usePortalPromptAnchor, withoutPromptSpace } from './use-portal-prompt-anchor'
import { useScrollbackRelease } from './use-scrollback-release'
import { useStickyPromptClip } from './use-sticky-prompt-clip'
import { useThreadResizePin } from './use-thread-resize-pin'
import { useTimelineReveal } from './use-timeline-reveal'
import { useNewerPagePin, useTranscriptEdgePaging } from './use-transcript-edge-paging'
import { useTurnWindow } from './use-turn-window'
import { useWheelScrollHoverRest } from './use-wheel-scroll-hover-rest'

type ThreadMessageComponents = ComponentProps<typeof ThreadPrimitive.MessageByIndex>['components']

export type MessageGroup = { id: string; weight: number } & (
  | { index: number; kind: 'standalone' }
  | { ids: string[]; indices: number[]; kind: 'turn' }
)

// "Show earlier" still pages by paint weight, so an agentic turn and a
// short exchange cost different amounts of history. This is the logical
// page available to scroll/search, not the mounted DOM: useTurnWindow owns
// that, including when several pages have accumulated.
const RENDER_BUDGET = 600
// Never offer "Show earlier" over fewer turns than this, however heavy they
// are. A weight-only cut on a session of enormous turns put the button two
// turns from the bottom, where it reads as broken rather than as paging — the
// user has not been given enough transcript to have gone looking for more. The
// store window caps what the DOM can reach at all, so a floor here stays
// bounded.
const MIN_VISIBLE_GROUPS = 8

// Whether a page prepend may record its distance-from-bottom anchor. A
// settled load has a position the user chose. An UNSETTLED load only has one
// when it is pinned to the bottom: the settle loop rewrites scrollTop to the
// bottom every frame, so the measured distance is the truth and the restore
// effect re-pins in the same commit the taller tree lands in. An unsettled
// OFFSET load is still being applied — recording it would clobber the
// remembered offset with a way-point (#99920 regressed exactly this way).
export const shouldAnchorBeforePrepend = (settled: boolean, target: ThreadScrollState): boolean =>
  settled || target.kind === 'bottom'
// Auto-spent budget pages while a parked reading offset waits for the tree
// to cover it (see the grow effect). The real bound is the transcript
// itself; this only stops a truncated-window fetch that never lands from
// re-arming forever.
const PARKED_OFFSET_MAX_PAGES = 96

// A reader parked this long has stopped scrolling past the composer; bring it back.
const COMPOSER_UNDIM_AFTER_STALL_MS = 5000
/** Keys that mean "take the viewport back" mid-jump. */
const SMOOTH_JUMP_TAKEOVER_KEYS: Record<string, true> = {
  ' ': true,
  ArrowUp: true,
  Home: true,
  PageUp: true,
  Spacebar: true
}

// Browsers may quantize a requested scrollTop to a nearby device-pixel
// boundary. use-stick-to-bottom otherwise compares the lower actual value to
// the integer target forever, re-requesting the same instant scroll every
// frame. Treat a subpixel remainder as achieved; larger gaps still follow new
// streamed content normally.
const SCROLL_TARGET_EPSILON_PX = 0.5

// True while the user holds a non-collapsed text selection inside the
// transcript. use-stick-to-bottom only pauses for a selection while the mouse
// button is still down — a selection that persists after mouse-up must also
// pin the viewport, or streaming growth yanks it out from under the user
// (#115464). A collapsed caret (or a selection outside the transcript, e.g.
// in the composer) never pins.
export function hasTranscriptTextSelection(scrollElement?: Element | null): boolean {
  if (typeof document === 'undefined') {
    return false
  }

  const selection = document.getSelection()

  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    return false
  }

  if (!scrollElement) {
    return true
  }

  const { anchorNode, focusNode } = selection

  return Boolean((anchorNode && scrollElement.contains(anchorNode)) || (focusNode && scrollElement.contains(focusNode)))
}

export const resolveThreadScrollTarget: GetTargetScrollTop = (targetScrollTop, { scrollElement }) => {
  if (hasTranscriptTextSelection(scrollElement)) {
    return scrollElement.scrollTop
  }

  const currentScrollTop = scrollElement.scrollTop
  const remaining = targetScrollTop - currentScrollTop

  return remaining >= 0 && remaining <= SCROLL_TARGET_EPSILON_PX ? currentScrollTop : targetScrollTop
}

/** Near-bottom slack for a run-start snap. Wider than the subpixel epsilon
 *  use-stick-to-bottom uses for resize follow — a follow-up sent a line or two
 *  off the bottom should still track, but a reader in history must not yank. */
export const RUN_START_SNAP_THRESHOLD_PX = 64

export function shouldSnapOnRunStart(remainingPx: number, thresholdPx = RUN_START_SNAP_THRESHOLD_PX): boolean {
  return remainingPx < thresholdPx
}

// True when the pin-to-bottom settle should re-arm. A same-session refresh
// (transcript briefly emptied and repopulated under the same key) must keep
// the reader's position; only a session switch or a cold-load arrival re-pins.
export function shouldRePinOnTranscriptReload(opts: { sessionSwitched: boolean; settledNonEmpty: boolean }): boolean {
  return opts.sessionSwitched || !opts.settledNonEmpty
}

interface ThreadMessageListProps {
  clampToComposer: boolean
  components: ThreadMessageComponents
  emptyPlaceholder?: ReactNode
  loadingIndicator?: ReactNode
  sessionId?: string | null
  sessionKey?: string | null
  /** A routed session is still loading into this surface (the thread spinner
   *  is up). Holds `data-session-switching` for that phase. */
  sessionLoading?: boolean
  scrollProfile?: string
}

// Group each user message with the assistant turn(s) that follow it so the
// human bubble can `position: sticky` against the scroller across its whole
// turn (see StickyHumanMessageContainer in thread.tsx).
export function buildGroups(signature: string, portal = false): MessageGroup[] {
  if (!signature) {
    return []
  }

  const messages = signature.split('\n').map(row => {
    const [index, id, role, weight] = row.split(':')

    return { id, index: Number(index), role, weight: Number(weight) || 1 }
  })

  const groups: MessageGroup[] = []

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]

    // A page can start mid-turn. Route its contiguous reply through the
    // same portal plan instead of mounting individual fallback tool runs.
    const reply = portal && (message.role === 'assistant' || message.role === 'background')
    if (message.role !== 'user' && !reply) {
      groups.push({ id: message.id, index: message.index, kind: 'standalone', weight: message.weight })

      continue
    }

    const indices = [message.index]
    const ids = [message.id]
    let weight = message.weight

    while (i + 1 < messages.length && messages[i + 1].role !== 'user') {
      weight += messages[++i].weight
      indices.push(messages[i].index)
      ids.push(messages[i].id)
    }

    groups.push({ id: message.id, ids, indices, kind: 'turn', weight })
  }

  return groups
}

// Walk turns newest-first, summing their render weights until the budget is met;
// everything before the first kept turn is hidden. `minVisible` turns are kept
// regardless of weight (the exempt newest turn counts as one of them). With
// `exemptNewest` the newest turn is kept AND left out of the sum, so a turn
// whose weight is still changing cannot move the cut. Returns the index of that
// first visible group.
export function firstVisibleGroupIndex(
  groups: readonly MessageGroup[],
  budget: number,
  minVisible = 0,
  exemptNewest = false
): number {
  const budgetedEnd = exemptNewest ? Math.max(0, groups.length - 1) : groups.length
  let firstVisible = budgetedEnd

  for (let i = budgetedEnd - 1, weight = 0; i >= 0; i--) {
    weight += groups[i].weight
    firstVisible = i

    if (weight >= budget) {
      break
    }
  }

  return Math.min(firstVisible, Math.max(0, groups.length - minVisible))
}

const firstMessageIndex = (group: MessageGroup) => (group.kind === 'turn' ? group.indices[0] : group.index)

/** A group's React key: its first message's row key, as the rows render it. */
function groupRowKey(group: MessageGroup, rowKeys: readonly string[]): string {
  return rowKeys[firstMessageIndex(group)] ?? group.id
}

interface TurnRowProps {
  components: ThreadMessageComponents
  group: MessageGroup
  resetKey: string
  tailRef?: RefObject<HTMLDivElement | null>
}

// Reuse every overlapping turn when the window moves. In particular, keep
// sticky prompts inside their full turn and don't remount the live tail.
const TurnRow = memo(function TurnRow({ components, group, resetKey, tailRef }: TurnRowProps) {
  return (
    <div
      className="flex min-w-0 flex-col gap-(--conversation-turn-gap) pb-(--conversation-turn-gap)"
      data-slot="aui_message-group"
      ref={tailRef}
    >
      <MessageRenderBoundary resetKey={resetKey}>
        {group.kind === 'turn' ? (
          <div
            className="composer-human-ai-pair-container relative flex min-w-0 flex-col gap-(--conversation-turn-gap)"
            data-slot="aui_turn-pair"
          >
            <ResponseMessages components={components} ids={group.ids} />
          </div>
        ) : (
          <StandaloneMessage components={components} id={group.id} />
        )}
      </MessageRenderBoundary>
    </div>
  )
})

// Secondary windows hide the titlebar chrome, so the scroller runs to
// the window's top edge and streamed text slides up under the OS
// traffic lights. Content padding alone scrolls away with the text — a
// fixed opaque strip (the titlebar's drag region) masks anything behind
// it and keeps the window draggable, matching the main window's header.
// NB: CSS calc() requires whitespace around the +/- operator. This string is
// assigned verbatim to the --sticky-human-top inline style below (it does not
// go through Tailwind, which would auto-space it), so the spaces are load-
// bearing — without them the declaration is invalid, gets dropped, and the
// sticky user bubble falls back to its ~4px default and slides under the OS
// traffic lights.
const SECONDARY_TITLEBAR_GAP = 'calc(var(--titlebar-height) + 0.75rem)'

function SecondaryTitlebarStrip() {
  return (
    <div
      aria-hidden="true"
      className="absolute inset-x-0 top-0 z-10 h-(--titlebar-height) bg-background [-webkit-app-region:drag]"
    />
  )
}

function TranscriptEdgeButton({
  label,
  marginClass,
  onClick,
  visible
}: {
  label: string
  marginClass: string
  onClick: () => void
  visible: boolean
}) {
  if (!visible) {
    return null
  }

  return (
    <button
      className={cn(
        'mx-auto rounded-full border border-border/65 bg-(--composer-fill) px-3 py-1 text-xs text-muted-foreground hover:text-foreground',
        marginClass
      )}
      onClick={onClick}
      type="button"
    >
      {label}
    </button>
  )
}

function ThreadComposerClearance({
  clearanceRef,
  visible
}: {
  clearanceRef: RefObject<HTMLDivElement | null>
  visible: boolean
}) {
  if (!visible) {
    return null
  }

  return (
    <div
      aria-hidden="true"
      className="shrink-0"
      data-slot={COMPOSER_CLEARANCE_SLOT}
      ref={clearanceRef}
      style={{ height: 'var(--thread-last-message-clearance)' }}
    />
  )
}

// A historical window is a static display page; use-stick-to-bottom must
// never snap scrollTop down to the bottom of a newly appended historical page
// (including the final page that retires newerAvailable) and skip past the
// rows the reader is scrolling into.
function useThreadScrollOwner(
  sessionId: string | null,
  paneVisible: boolean,
  isHistorical: boolean,
  returnToLatest?: () => void
) {
  const isHistoricalRef = useRef(false)
  isHistoricalRef.current = isHistorical

  const targetScrollTop = useCallback<GetTargetScrollTop>((target, context) => {
    if (isHistoricalRef.current) {
      return context.scrollElement.scrollTop
    }

    return resolveThreadScrollTarget(target, context)
  }, [])

  // Only explicit jumps may spring: resize-follow can't distinguish token growth
  // from a session switch, and animating a bulk relayout loses the reader's place.
  const stick = useStickToBottom({ initial: 'instant', resize: 'instant', targetScrollTop })
  const { isAtBottom, scrollRef, scrollToBottom, stopScroll } = stick

  // #115464: even an explicit snap must not re-lock a reader with a selection.
  const scrollToBottomUnlessSelecting = useCallback(
    (...args: Parameters<typeof scrollToBottom>) => {
      if (hasTranscriptTextSelection(scrollRef.current)) {
        return undefined
      }

      return scrollToBottom(...args)
    },
    [scrollRef, scrollToBottom]
  )

  const portal = usePortalShell()
  const scrollSessionId = useThreadSessionScrollId(sessionId)
  const cancelRestoreRef = useRef<(() => void) | null>(null)
  const jumpRestoreRef = useRef<((animation: Animation) => unknown) | null>(null)
  const { smoothJumpRef, startJump } = useThreadJumpStarter({ jumpRestoreRef, scrollToBottomUnlessSelecting })
  const requestToLatest = useThreadJumpToLatest({ isHistorical, returnToLatest, startJump, stopScroll })
  useThreadBottomFollow({
    isAtBottom,
    isHistorical,
    paneVisible,
    requestToLatest,
    scrollRef,
    scrollSessionId,
    scrollToBottomUnlessSelecting
  })
  useThreadEditHold(scrollRef, stopScroll)
  useThreadRunStartSnap(cancelRestoreRef, stick, portal, scrollToBottomUnlessSelecting)

  return {
    cancelRestoreRef,
    jumpRestoreRef,
    portal,
    requestToLatest,
    scrollSessionId,
    scrollToBottomUnlessSelecting,
    smoothJumpRef,
    stick
  }
}

function useThreadSessionScrollId(sessionId: string | null): string | null {
  const surfaceId = useComposerSurfaceId()

  return sessionId ?? surfaceId
}

function useThreadJumpStarter({
  jumpRestoreRef,
  scrollToBottomUnlessSelecting
}: {
  jumpRestoreRef: React.MutableRefObject<((animation: Animation) => unknown) | null>
  scrollToBottomUnlessSelecting: (...args: Parameters<ScrollToBottom>) => unknown
}) {
  // Non-zero while a smooth jump owns the viewport. Used to suppress the
  // restore ResizeObserver pin and to distinguish the spring's own scroll
  // frames from a user takeover. Cleared when the jump promise settles.
  const smoothJumpRef = useRef(0)

  const startJump = useCallback(
    (animation: Animation) => {
      const instant = animation === 'instant'
      const token = instant ? 0 : smoothJumpRef.current + 1

      if (!instant) {
        smoothJumpRef.current = token
      }

      const result = jumpRestoreRef.current
        ? jumpRestoreRef.current(animation)
        : scrollToBottomUnlessSelecting({ animation })

      if (instant) {
        return
      }

      if (!(result instanceof Promise)) {
        if (smoothJumpRef.current === token) {
          smoothJumpRef.current = 0
        }

        return
      }

      void result.finally(() => {
        if (smoothJumpRef.current === token) {
          smoothJumpRef.current = 0
        }
      })
    },
    [jumpRestoreRef, scrollToBottomUnlessSelecting]
  )

  return { smoothJumpRef, startJump }
}

function useThreadJumpToLatest({
  isHistorical,
  returnToLatest,
  startJump,
  stopScroll
}: {
  isHistorical: boolean
  returnToLatest?: () => void
  startJump: (animation: Animation) => void
  stopScroll: () => void
}): () => void {
  const pendingAnimationRef = useRef<Animation | null>(null)
  const takePendingAnimation = useCallback(() => {
    const animation = pendingAnimationRef.current
    pendingAnimationRef.current = null

    return animation
  }, [])

  const requestJump = useCallback(() => {
    const animation = threadJumpAnimation()

    if (isHistorical) {
      // returnToLatest only queues a React selection change. Running the spring
      // in this tick would measure the historical page, whose scrollTop the
      // jump returns unchanged. Clear the old bottom lock first so the library
      // does not instantly follow the incoming page, then finish on commit.
      pendingAnimationRef.current = animation
      stopScroll()
      returnToLatest?.()

      return
    }

    startJump(animation)
  }, [isHistorical, returnToLatest, startJump, stopScroll])

  // Layout effect, not effect: arm the spring in the same commit that mounts
  // the live tail, before its ResizeObserver and before paint.
  useLayoutEffect(() => {
    if (isHistorical || pendingAnimationRef.current == null) {
      return
    }

    const animation = takePendingAnimation()

    if (animation != null) {
      startJump(animation)
    }
  }, [isHistorical, startJump, takePendingAnimation])

  return requestJump
}

function useThreadBottomFollow({
  isAtBottom,
  isHistorical,
  paneVisible,
  requestToLatest,
  scrollRef,
  scrollSessionId,
  scrollToBottomUnlessSelecting
}: {
  isAtBottom: boolean
  isHistorical: boolean
  paneVisible: boolean
  requestToLatest: () => void
  scrollRef: React.RefObject<HTMLElement | null>
  scrollSessionId: string | null
  scrollToBottomUnlessSelecting: (...args: Parameters<ScrollToBottom>) => unknown
}) {
  useEffect(() => {
    const atBottom = isAtBottom && !isHistorical
    const publisher = { paneVisible, sessionId: scrollSessionId }
    const el = scrollRef.current

    publishThreadAtBottom(atBottom, publisher)

    if (atBottom || !el) {
      return
    }

    let timer = 0

    const arm = () => {
      publishThreadAtBottom(false, publisher)
      clearTimeout(timer)
      timer = window.setTimeout(() => publishThreadAtBottom(false, publisher, false), COMPOSER_UNDIM_AFTER_STALL_MS)
    }

    arm()
    el.addEventListener('scroll', arm, { passive: true })

    return () => {
      clearTimeout(timer)
      el.removeEventListener('scroll', arm)
    }
  }, [isAtBottom, isHistorical, paneVisible, scrollRef, scrollSessionId])

  useEffect(
    () => () => resetPublishedThreadScroll({ paneVisible, sessionId: scrollSessionId }),
    [paneVisible, scrollSessionId]
  )

  // Floating jump button (outside this subtree) → return to the bottom. Both
  // the armed-restore path and the plain path use the same spring; reduced
  // motion still jumps instantly.
  useEffect(() => onScrollToBottomRequest(requestToLatest, scrollSessionId), [requestToLatest, scrollSessionId])

  // Waking from display: hidden (HUD mode hides the main window; OS hide does
  // the same to any window): rAF and ResizeObserver may have been frozen, so
  // the virtualizer's measurements — and scrollTop itself — are stale. Active
  // turns disable Chromium's background throttling, which can keep visibility
  // pinned at `visible`; window focus is then the only foreground edge. If the
  // user was following the bottom, re-anchor on either signal. Consult this
  // thread's local state rather than the composer-facing global mirror, which
  // can be overwritten by another mounted pane; leave a scrolled-up reader
  // exactly where they were.
  useEffect(
    () =>
      subscribeToThreadForeground(
        () => paneVisible && isAtBottom && !isHistorical,
        () => {
          const el = scrollRef.current
          if (el && !hasTranscriptTextSelection(el)) {
            el.scrollTop = threadScrollTargetTop(THREAD_SCROLL_BOTTOM, el)
            void scrollToBottomUnlessSelecting('instant')
          }
        }
      ),
    [isAtBottom, isHistorical, paneVisible, scrollRef, scrollToBottomUnlessSelecting]
  )
}

function useThreadEditHold(scrollRef: React.RefObject<HTMLElement | null>, stopScroll: () => void) {
  const endEditHold = useCallback(() => {
    scrollRef.current?.removeAttribute('data-editing')
  }, [scrollRef])

  // Inline edit grows a sticky bubble. Escape before focus/layout so the
  // resize-follow can't snap scrollTop; native anchoring holds the viewport.
  const beginEditHold = useCallback(() => {
    const el = scrollRef.current

    if (!el) {
      return
    }

    endEditHold()
    stopScroll()
    el.setAttribute('data-editing', 'true')
  }, [endEditHold, scrollRef, stopScroll])

  useEffect(() => onThreadEditOpen(beginEditHold), [beginEditHold])
  useEffect(() => onThreadEditClose(endEditHold), [endEditHold])
  useEffect(() => () => endEditHold(), [endEditHold])
}

function useTranscriptRenderBudget(sessionKey: string | null | undefined) {
  const [renderBudget, setRenderBudget] = useState(RENDER_BUDGET)
  const [owner, setOwner] = useState(sessionKey)
  if (sessionKey !== owner) {
    setOwner(sessionKey)
    setRenderBudget(RENDER_BUDGET)
  }

  return [renderBudget, setRenderBudget] as const
}

// Bind persistence to this transcript, not whichever Bot most recently
// changed the global profile. Visibility changes do not transfer ownership.
function useThreadScrollStorageKey(sessionKey: string | null | undefined, scrollProfile: string | undefined): string {
  const [scrollOwner, setScrollOwner] = useState(() => ({
    sessionKey,
    profile: scrollProfile,
    storageKey: threadScrollStorageKey(scrollProfile)
  }))

  if (scrollOwner.sessionKey !== sessionKey || scrollOwner.profile !== scrollProfile) {
    setScrollOwner({ sessionKey, profile: scrollProfile, storageKey: threadScrollStorageKey(scrollProfile) })
  }

  return scrollOwner.storageKey
}

// New run → snap to the latest turn only when already near the bottom.
function useThreadRunStartSnap(
  cancelRestoreRef: RefObject<(() => void) | null>,
  { scrollRef, state }: ReturnType<typeof useStickToBottom>,
  portal: boolean,
  scrollToBottomUnlessSelecting: (...args: Parameters<ScrollToBottom>) => unknown
): void {
  useAuiEvent('thread.runStart', () => {
    cancelRestoreRef.current?.()
    // The library's near-bottom band includes a reader who explicitly escaped.
    if (portal && !state.isAtBottom) {
      return
    }

    const el = scrollRef.current

    if (el && shouldSnapOnRunStart(el.scrollHeight - el.scrollTop - el.clientHeight)) {
      scrollToBottomUnlessSelecting('instant')
    }
  })
}

function isScrollbackReleaseBusy(
  loadSettledRef: RefObject<boolean>,
  restoreFromBottomRef: RefObject<unknown>,
  windowRequestRef: RefObject<unknown>,
  scrollRef: RefObject<HTMLElement | null>
): boolean {
  return (
    !loadSettledRef.current ||
    restoreFromBottomRef.current != null ||
    windowRequestRef.current != null ||
    hasTranscriptTextSelection(scrollRef.current)
  )
}

/** The rendered window (budget + rows) each viewport last committed. A reveal that changes
 *  neither is not a window commit. */
const committedWindowByViewport = new WeakMap<HTMLElement, { budget: number; signature: string }>()

const ThreadMessageListInner: FC<ThreadMessageListProps> = ({
  clampToComposer,
  components,
  emptyPlaceholder,
  loadingIndicator,
  sessionId = null,
  scrollProfile,
  sessionKey,
  sessionLoading = false
}) => {
  // TWO signatures, deliberately split. The STRUCTURAL one (ids/roles/count)
  // changes only when messages are added/removed/swapped — it keys the error
  // boundaries and the row identity. The WEIGHT one (parts + character cost)
  // ticks while a streaming turn appends content — it feeds only the render
  // budget. Folding weights into the structural key handed every boundary a
  // new resetKey per appended part, which reconciled every turn's subtree on
  // every tick (measured: 540 wasted Block renders per explain() sample with
  // two threads streaming).
  const structuralSignature = useAuiState(s =>
    s.thread.messages.map((message, index) => `${index}:${message.id}:${responseMessageRole(message)}`).join('\n')
  )

  const weightSignature = useAuiState(s =>
    s.thread.messages.map(message => messagePaintWeight(message.content)).join(',')
  )

  const { t } = useI18n()
  // Row structure is memoized on the STRUCTURAL signature only, so streaming
  // part-appends can't churn group identity (that would defeat the rows memo
  // below on every tick). Weights are folded in separately for the budget.
  const identitySignature = useAuiState(s => transcriptIdentitySignature(s.thread.messages))
  const [rowKeyLedger] = useState(() => new TranscriptRowKeys())
  const renderEmpty = !structuralSignature && Boolean(emptyPlaceholder)

  const { olderAvailable, expandWindow, expandNewerWindow, isHistorical, newerAvailable, returnToLatest } =
    useTranscriptWindow()

  const paneVisible = usePaneVisible()
  const owner = useThreadScrollOwner(sessionId, paneVisible, isHistorical, returnToLatest)
  const { cancelRestoreRef, jumpRestoreRef, requestToLatest, smoothJumpRef } = owner
  const { portal, scrollSessionId, scrollToBottomUnlessSelecting, stick } = owner
  const { contentRef, isAtBottom, scrollRef, stopScroll } = stick

  const groups = useMemo(() => buildGroups(structuralSignature, portal), [structuralSignature, portal])
  const hasGroups = groups.length > 0

  const [renderBudget, setRenderBudget] = useTranscriptRenderBudget(sessionKey)

  // Where to land after a prepend, in distance-from-bottom (survives the
  // height change). Shared by "Show earlier" and the saved-offset restore.
  const restoreFromBottomRef = useRef<number | null>(null)
  // scrollHeight when the anchor was recorded. The restore effect below also
  // runs on commits that do not grow the content: a "Show earlier" request
  // can publish its store page a commit later. Wait for the taller tree or
  // the real prepend will be unanchored.
  const anchorHeightRef = useRef<number | null>(null)
  // False from a session switch until the settle loop below parks the
  // transcript at its true bottom. While false, scrollTop is a way-point of a
  // load in progress, not a reading position anyone chose — never anchor to it.
  const loadSettledRef = useRef(false)
  const loadTargetRef = useRef<ThreadScrollState>(THREAD_SCROLL_BOTTOM)
  const applyRestoreRef = useRef<(() => void) | null>(null)
  // Pages auto-spent toward the current parked offset; reset at each park.
  const autoGrowPagesRef = useRef(0)
  // Bumped when the settle loop parks an offset, so the grow effect below
  // re-runs with fresh state even when no other dependency changed.
  const [restoreGrowTick, setRestoreGrowTick] = useState(0)
  const windowRequestRef = useRef<object | null>(null)
  const windowCommitRef = useRef<string | null>(null)
  const isRunning = useAuiState(s => s.thread.isRunning)
  // Read by the resize-pin callback so a turn boundary doesn't rebuild its
  // scroll listener and ResizeObserver.
  const isRunningRef = useRef(isRunning)
  isRunningRef.current = isRunning
  const clearanceRef = useRef<HTMLDivElement>(null)
  const settleKeyRef = useRef(sessionKey)
  const hiddenPreservedRef = useRef<HiddenScrollSnapshot | null>(null)
  const latestHiddenSnapshotRef = useRef({ budget: renderBudget, signature: structuralSignature })
  latestHiddenSnapshotRef.current = { budget: renderBudget, signature: structuralSignature }

  const anchorBeforePrepend = useCallback(() => {
    const el = scrollRef.current

    if (!el || !shouldAnchorBeforePrepend(loadSettledRef.current, loadTargetRef.current)) {
      return
    }

    // Preserve bottom intent rather than a temporary gap before resize-follow.
    restoreFromBottomRef.current =
      liveScrollStateRef.current.kind === 'bottom' ? el.clientHeight : el.scrollHeight - el.scrollTop
    anchorHeightRef.current = el.scrollHeight
  }, [scrollRef])

  // Weights (part count + visible character cost) fold into the BUDGET only.
  // Group identity stays structural, so a streaming append re-runs this cheap
  // sum — not the row JSX. Settled content hits messagePaintWeight's WeakMap.
  const weightedGroups = useMemo(() => {
    const weights = weightSignature.split(',').map(w => Number(w) || 1)

    return groups.map(group => ({
      ...group,
      weight:
        group.kind === 'turn'
          ? group.indices.reduce((sum, index) => sum + (weights[index] ?? 1), 0)
          : (weights[group.index] ?? 1)
    }))
  }, [groups, weightSignature])

  const rowKeys = useMemo(() => rowKeyLedger.resolve(identitySignature), [identitySignature, rowKeyLedger])

  const groupKeys = useMemo(() => groups.map(group => groupRowKey(group, rowKeys)), [groups, rowKeys])
  const budgetCut = firstVisibleGroupIndex(weightedGroups, renderBudget, MIN_VISIBLE_GROUPS, true)

  const { growBudget, hiddenCount, pinFirstMountedRow } = useNewerPagePin({
    budgetCut,
    groupKeys,
    groups: weightedGroups,
    holding: isHistorical,
    sessionKey
  })

  const pageKeys = useMemo(() => groupKeys.slice(hiddenCount), [groupKeys, hiddenCount])
  const branch = useThreadBranchFork(sessionId, sessionKey, portal, groups, hiddenCount, olderAvailable)

  // Secondary windows (new-session scratch, subagent watch, cmd-click pop-out)
  // hide the titlebar tool cluster + session header, but the OS traffic lights
  // still sit in the top-left, so reserve the titlebar gap above the transcript.
  const secondaryWindow = isSecondaryWindow()

  const threadContentTopPad = secondaryWindow
    ? 'pt-[calc(var(--titlebar-height)+0.75rem)]'
    : 'pt-[calc(var(--titlebar-height)-0.5rem)]'

  // Live scroll state of the CURRENT session, updated on every scroll event
  // AND on content height changes (ResizeObserver). The RO leg is what keeps
  // the recorded distance-from-bottom honest: async relayout (images,
  // highlight, newly measured turns) changes scrollHeight WITHOUT a scroll
  // event, so a scroll-only cache records a stale offset (the gap #70478's
  // review threads flagged). Both legs write stateFromMetrics(el).
  const scrollStorageKey = useThreadScrollStorageKey(sessionKey, scrollProfile)
  const restoredStorageKeyRef = useRef(scrollStorageKey)

  const liveScrollStateRef = useRef<ThreadScrollState>(THREAD_SCROLL_BOTTOM)
  // Key the restore loop has already applied to the current transcript — the
  // record gate: an instance records only the state it actually showed under
  // its own key (an empty-transcript instance still holds the PREVIOUS
  // session's live state and must not file it under the new key).
  const restoredContentKeyRef = useRef<string | null | undefined>(undefined)

  const pinOptions = {
    clearanceRef,
    isHistorical,
    isSelecting: hasTranscriptTextSelection,
    loadSettledRef,
    paneVisible,
    portal,
    stick
  }
  const { anchorRef, tailRef } = usePortalPromptAnchor({
    ...pinOptions,
    groupKeys,
    isRunning,
    sessionKey,
    sessionLoading,
    storageKey: scrollStorageKey,
    tail: groups.at(-1)
  })
  useThreadResizePin({ ...pinOptions, isRunningRef, liveScrollStateRef })

  // A close or switch mid-settle must never persist transient clamped metrics.
  const record = useCallback(() => {
    if (sessionKey && loadSettledRef.current && restoredContentKeyRef.current === sessionKey) {
      const position = withoutPromptSpace(liveScrollStateRef.current, anchorRef.current)
      saveThreadScrollPosition(sessionKey, position, scrollStorageKey)
    }
  }, [anchorRef, scrollStorageKey, sessionKey])

  useEffect(() => {
    window.addEventListener('beforeunload', record)

    return () => window.removeEventListener('beforeunload', record)
  }, [record])

  // Restore remembered scroll position on mount and session switch; keep-alive
  // reveals preserve settled state without re-arming the visibility mask.
  useLayoutEffect(() => {
    const el = scrollRef.current

    if (!el) {
      return
    }

    if (!paneVisible) {
      // Structure only: a geometry read in a just-hidden slot forces a layout of its skipped rows.
      hiddenPreservedRef.current =
        loadSettledRef.current && restoredContentKeyRef.current === sessionKey && hasGroups
          ? { ...latestHiddenSnapshotRef.current, key: sessionKey, storageKey: scrollStorageKey }
          : null
      loadSettledRef.current = false
      restoredContentKeyRef.current = null
      restoreFromBottomRef.current = null
      return
    }

    const storageKey = scrollStorageKey
    const preserved = hiddenPreservedRef.current
    hiddenPreservedRef.current = null
    const skipMaskOnReveal = isHiddenScrollPreserved(
      preserved,
      { ...latestHiddenSnapshotRef.current, key: sessionKey, storageKey },
      hasGroups
    )
    const sessionSwitched = settleKeyRef.current !== sessionKey || restoredStorageKeyRef.current !== storageKey
    restoredStorageKeyRef.current = storageKey

    const plan = planThreadScrollRestore(
      sessionSwitched ? undefined : restoredContentKeyRef.current,
      sessionKey,
      hasGroups,
      loadSettledRef.current
    )

    restoredContentKeyRef.current = plan.gate

    if (plan.cold) {
      // Cold switch: transcript not landed yet (or emptied for a reload). The
      // DOM collapse clamps scrollTop to garbage, so forget the restore gate —
      // when content (re)arrives, reapply from memory. The previous session's
      // real state was already recorded by its own cleanup just before this.
      // Whatever anchor exists was measured against the tree that just
      // collapsed (the OUTGOING transcript, or stale rows shown under this key
      // before the swap) and would re-pin the arriving one to garbage. The
      // re-arm below restores from the remembered position instead.
      loadSettledRef.current = false
      settleKeyRef.current = sessionKey
      restoreFromBottomRef.current = null

      return record
    }

    if (!plan.restore) {
      // Same key, already settled: the restore is done, keep recording only.
      return record
    }

    const remembered = sessionKey ? getThreadScrollPosition(sessionKey, storageKey) : undefined
    let target = remembered ?? THREAD_SCROLL_BOTTOM

    // The previous session's parting state must not leak into this one: from
    // here every scroll/RO event describes the restored session.
    liveScrollStateRef.current = target
    loadTargetRef.current = target

    stopScroll()

    // Every scrollTop this effect writes is read back here, so the `scroll`
    // event it fires is recognised as ours below and cannot cancel the restore.
    let ownScrollTop: number | null = null

    const applyTarget = (node: HTMLElement, metrics?: { clientHeight: number; scrollHeight: number }) => {
      if (portal && hasTranscriptTextSelection(node)) {
        return
      }

      const box = metrics ?? { clientHeight: node.clientHeight, scrollHeight: node.scrollHeight }
      const top = threadScrollTargetTop(target, box)

      // One geometry read, then a write only when the viewport is actually off
      // target. Reading scrollTop back after the write forced a second layout
      // on every settle frame. Subpixel quantization stays inside the epsilon
      // the scroll handler already treats as "ours".
      if (Math.abs(node.scrollTop - top) > SCROLL_TARGET_EPSILON_PX) {
        node.scrollTop = top
      }

      ownScrollTop = top
    }

    applyRestoreRef.current = () => {
      applyTarget(el)
    }

    // A kept-alive reveal keeps its rows and geometry: the settle loop's first frame (which runs
    // before that frame paints) applies the target. Reading boxes here, mid-commit, forced an
    // extra document-wide style recalc and layout on every warm switch.
    if (!skipMaskOnReveal) {
      applyRestoreRef.current()
    }

    loadSettledRef.current = false
    // Skip the visibility mask when a kept-alive reveal's geometry is already intact.
    const releaseSwitching = skipMaskOnReveal ? () => {} : holdSessionSwitching(el)

    // An anchor captured for the OUTGOING transcript must not be applied to
    // this one — a switch owns the position outright. The empty→non-empty
    // re-arm is the SAME load, whose in-flight anchor is still correct.
    if (sessionSwitched) {
      settleKeyRef.current = sessionKey
      restoreFromBottomRef.current = null
    }

    let frame = 0
    let stableFrames = 0
    let lastHeight = -1

    const restoreResizeMetrics = () => readThreadScrollResizeMetrics(el, clearanceRef.current)
    // A kept-alive reveal takes its resize baseline in the first settle frame (post-commit,
    // before paint) instead of reading boxes mid-commit.
    let lastRestoreMetrics = skipMaskOnReveal ? null : restoreResizeMetrics()

    const settle = () => {
      const node = scrollRef.current

      if (!node) {
        return
      }

      lastRestoreMetrics ??= restoreResizeMetrics()

      const clientHeight = node.clientHeight
      const height = node.scrollHeight

      // Waiting cannot satisfy an offset beyond the current page. Park it
      // immediately so the paging effect can grow the scroll range.
      const clamped = target.kind === 'offset' && target.fromBottom > Math.max(0, height - clientHeight)

      stableFrames = height === lastHeight && !clamped ? stableFrames + 1 : 0
      lastHeight = height
      applyTarget(node, { clientHeight, scrollHeight: height })

      // A running bottom target never reaches a stable height: every streamed
      // token grows scrollHeight. Waiting for stability kept the paint mask
      // (data-session-switching) over a visibly streaming chat for the whole
      // frame cap (~270–500 ms) — HADESK-620. The initial apply already glued
      // the viewport to the bottom; release after that first frame and let
      // bottom-follow handle the growth.
      if (frame === 0 && target.kind === 'bottom' && isRunningRef.current) {
        releaseSwitching()
      }

      // A single confirming frame avoids repeating the same layout.
      if (clamped || stableFrames >= 1 || ++frame > 15) {
        releaseSwitching()

        if (target.kind === 'bottom') {
          // Hand back to use-stick-to-bottom locked, so late async growth
          // (images, highlight) keeps following the bottom.
          void scrollToBottomUnlessSelecting('instant')
          loadSettledRef.current = true
        } else if (clamped) {
          // Park the offset in the anchor so the restore effect
          // re-applies it the moment the taller tree lands — otherwise the
          // view is stranded at the clamped position. Keep loadSettled false:
          // anchorBeforePrepend skips while unsettled, so the parked offset
          // can't be overwritten by a mid-load anchor measurement. The restore
          // effect flips settled once it consumes the parked value.
          restoreFromBottomRef.current = target.fromBottom + node.clientHeight
          anchorHeightRef.current = height
          // Wake paging even when the current render budget has stopped growing.
          autoGrowPagesRef.current = 0
          setRestoreGrowTick(tick => tick + 1)
        } else {
          loadSettledRef.current = true
        }

        return
      }

      rafId = requestAnimationFrame(settle)
    }

    let rafId = requestAnimationFrame(settle)

    // Quiet frames are not layout completion: deferred Markdown and intrinsic
    // row measurements can change height after the initial settle. Retain the
    // restored target through those resizes until input or a live run takes over.
    // Bottom needs the same protection: the library follows on the next frame,
    // but a switch in this frame would otherwise persist the temporary gap.
    const resizeObserver = new ResizeObserver(() => {
      const next = restoreResizeMetrics()
      const previous = lastRestoreMetrics ?? next
      lastRestoreMetrics = next

      // A smooth jump owns scrollTop through the library's spring. Pinning
      // here would teleport past the animation; the library's own resize
      // follow takes over once the jump settles.
      if (smoothJumpRef.current > 0) {
        return
      }

      // ResizeObserver runs before paint; waiting for the next settle rAF
      // exposes a frame at the old offset when deferred markdown grows.
      // Once settled, only a transcript-row height change may re-pin — for a
      // bottom target too: a composer-only resize (every keystroke) used to
      // yank a view the user had moved away from the bottom back down.
      if (!loadSettledRef.current || shouldReapplyFrozenThreadScrollOffset(target, true, previous, next)) {
        applyTarget(el)
        liveScrollStateRef.current = threadScrollStateFromMetrics(el)
      }
    })

    if (contentRef.current) {
      resizeObserver.observe(contentRef.current)
    }

    let restoreActive = true

    const cancelRestore = () => {
      restoreActive = false
      applyRestoreRef.current = null
      resizeObserver.disconnect()
      cancelAnimationFrame(rafId)
      releaseSwitching()

      if (loadSettledRef.current) {
        return
      }

      // Input wins even at a clamped top, where no scroll event fires.
      stopScroll()
      loadSettledRef.current = true
      liveScrollStateRef.current = threadScrollStateFromMetrics(el)
      restoreFromBottomRef.current = el.scrollHeight - el.scrollTop
    }

    cancelRestoreRef.current =
      target.kind === 'offset'
        ? cancelRestore
        : () => {
            restoreActive = false
            resizeObserver.disconnect()
            // Streaming / timeline reveal took the transcript over. The mask
            // existed to hide this restore; it must not outlive it.
            releaseSwitching()
          }

    const onWheel = (event: WheelEvent) => {
      resizeObserver.disconnect()

      // A wheel/trackpad scroll-up is explicit reading intent. Break the
      // bottom-follow synchronously, before a same-frame content resize can
      // ask use-stick-to-bottom to re-pin while its delayed scroll handler
      // still considers the thread locked.
      if (event.deltaY < 0) {
        stopScroll()
      }

      if (event.deltaY !== 0) {
        cancelRestore()
      }
    }

    // While the spring writes scrollTop, the browser reports each downward step
    // as a scroll event. That is our animation, not the user; cancelling restore
    // on frame 1 would drop resize protection for the rest of the jump. An
    // upward move is a genuine takeover (wheel/touch/key/scrollbar) and still
    // cancels — the library's own scroll handler stops the animation too.
    let lastObservedScrollTop = skipMaskOnReveal ? null : el.scrollTop

    const onScroll = () => {
      const nextScrollTop = el.scrollTop
      const previousScrollTop = lastObservedScrollTop ?? nextScrollTop
      lastObservedScrollTop = nextScrollTop

      if (!restoreActive || ownScrollTop === null) {
        return
      }

      // The programmatic write already recorded its target. A quantized
      // scrollTop is still ours; recomputing the target first read
      // scrollHeight again and forced layout on every switch frame. A write
      // outside applyTarget (a parked-offset prepend, bottom-follow growth)
      // still lands on the target, so that check stays as the fallback.
      if (
        Math.abs(nextScrollTop - ownScrollTop) <= SCROLL_TARGET_EPSILON_PX ||
        nextScrollTop === threadScrollTargetTop(target, el)
      ) {
        return
      }

      if (smoothJumpRef.current > 0 && nextScrollTop >= previousScrollTop) {
        return
      }

      cancelRestore()
    }

    const onPointerDown = () => {
      if (smoothJumpRef.current > 0) {
        stopScroll()
      }

      cancelRestore()
    }

    const onTouchStart = () => {
      if (smoothJumpRef.current === 0) {
        return
      }

      stopScroll()
      cancelRestore()
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (smoothJumpRef.current > 0 && SMOOTH_JUMP_TAKEOVER_KEYS[event.key]) {
        stopScroll()
      }

      cancelRestore()
    }

    jumpRestoreRef.current = (animation: Animation) => {
      if (anchorRef.current && !hasTranscriptTextSelection(el)) {
        anchorRef.current.release()
        anchorRef.current = null
      }

      cancelRestore()
      // A jump replaces reading intent, including an in-flight prepend anchor.
      // Re-arm resize protection: deferred markdown may grow after this click.
      target = THREAD_SCROLL_BOTTOM
      restoreFromBottomRef.current = null
      liveScrollStateRef.current = target
      restoreActive = true

      const instant = animation === 'instant'

      // The library owns scrollTop for a smooth jump. A mid-jump commit must
      // not start a second spring competing with the one already running; the
      // armed jump's resize protection only re-pins after it settles.
      applyRestoreRef.current = () => {
        if (!instant && smoothJumpRef.current > 0) {
          return
        }

        applyTarget(el)
      }

      loadSettledRef.current = true

      if (instant) {
        applyTarget(el)
      }

      if (contentRef.current) {
        // Observe below starts from the CURRENT metrics: a stale pre-jump
        // measurement would make the first callback look like growth and snap.
        lastRestoreMetrics = restoreResizeMetrics()
        resizeObserver.observe(contentRef.current)
      }

      return scrollToBottomUnlessSelecting({ animation })
    }

    el.addEventListener('wheel', onWheel, { passive: true })
    el.addEventListener('scroll', onScroll, { passive: true })
    el.addEventListener('pointerdown', onPointerDown, { passive: true })
    el.addEventListener('touchstart', onTouchStart, { passive: true })
    el.addEventListener('keydown', onKeyDown)

    return () => {
      cancelRestoreRef.current = null
      applyRestoreRef.current = null
      resizeObserver.disconnect()
      jumpRestoreRef.current = null
      el.removeEventListener('wheel', onWheel)
      el.removeEventListener('scroll', onScroll)
      el.removeEventListener('pointerdown', onPointerDown)
      el.removeEventListener('touchstart', onTouchStart)
      el.removeEventListener('keydown', onKeyDown)
      cancelAnimationFrame(rafId)
      releaseSwitching()
      record()
    }
  }, [
    anchorRef,
    cancelRestoreRef,
    contentRef,
    hasGroups,
    jumpRestoreRef,
    paneVisible,
    portal,
    record,
    scrollRef,
    scrollStorageKey,
    scrollToBottomUnlessSelecting,
    sessionKey,
    smoothJumpRef,
    stopScroll
  ])

  // The load phase of a switch: the route names a session whose transcript
  // has not arrived. The restore loop above takes over the marker when it does.
  useLayoutEffect(() => {
    if (!sessionLoading || !paneVisible) {
      return
    }

    return holdSessionSwitching(scrollRef.current)
  }, [paneVisible, scrollRef, sessionLoading])

  // A thread can mount with a run already active, without a runStart event.
  useEffect(() => {
    if (isRunning) {
      cancelRestoreRef.current?.()
    }
  }, [cancelRestoreRef, hasGroups, isRunning, sessionKey])

  // A window request owns no position while in flight. Capture at application
  // time, when the reader may be somewhere else. A session/visibility change
  // invalidates the callback, including an old promise resolving after reveal.
  useLayoutEffect(
    () => () => {
      windowRequestRef.current = null
      windowCommitRef.current = null
    },
    [paneVisible, scrollStorageKey, sessionKey]
  )

  const releaseParkedRestore = useCallback(() => {
    if (!loadSettledRef.current && restoreFromBottomRef.current != null) {
      cancelRestoreRef.current?.()
      restoreFromBottomRef.current = null
    }
  }, [cancelRestoreRef])

  const growWindow = useCallback(async () => {
    if (!paneVisible || windowRequestRef.current || windowCommitRef.current != null) {
      return
    }

    const request = {}
    windowRequestRef.current = request
    let captured = false

    try {
      const applied = await expandWindow(() => {
        if (windowRequestRef.current !== request) {
          return
        }

        captured = true
        windowCommitRef.current = structuralSignature
        anchorBeforePrepend()
        setRenderBudget(budget => growBudget(budget, RENDER_BUDGET))
      })

      if (windowRequestRef.current === request) {
        if (applied === false || !captured) {
          windowCommitRef.current = null
          releaseParkedRestore()
        } else {
          autoGrowPagesRef.current += 1
        }
      }
    } catch {
      // The existing Show earlier button remains the explicit retry path.
      if (windowRequestRef.current === request) {
        windowCommitRef.current = null
        releaseParkedRestore()
      }
    } finally {
      if (windowRequestRef.current === request) {
        windowRequestRef.current = null
        setRestoreGrowTick(tick => tick + 1)
      }
    }
  }, [
    anchorBeforePrepend,
    expandWindow,
    growBudget,
    paneVisible,
    releaseParkedRestore,
    setRenderBudget,
    structuralSignature
  ])

  // Prepend an older page while preserving the on-screen position. The user is
  // scrolled up (reading history) so the stick-to-bottom lock is escaped and
  // won't fight this manual restore. Spend the already-materialized DOM page
  // first; only when that is exhausted pull more messages out of the session
  // store (#55191).
  const showEarlier = useCallback(() => {
    const action = resolveShowEarlierAction(hiddenCount, olderAvailable)

    if (!action) {
      return
    }

    if (action === 'window') {
      void growWindow()
    } else {
      anchorBeforePrepend()
      setRenderBudget(budget => growBudget(budget, RENDER_BUDGET))
    }
  }, [anchorBeforePrepend, growBudget, growWindow, hiddenCount, olderAvailable, setRenderBudget])

  // A historical page appends below the reader. Disarm the old bottom
  // restore even if the explicit button (not a scroll event) requested it.
  const holdForNewer = useCallback(() => {
    cancelRestoreRef.current?.()
    applyRestoreRef.current = null
    pinFirstMountedRow()
  }, [cancelRestoreRef, pinFirstMountedRow])

  const { showNewer } = useTranscriptEdgePaging({
    scrollRef,
    sessionKey,
    paneVisible,
    hiddenCount,
    olderAvailable,
    isAtBottom,
    isHistorical,
    newerAvailable,
    loadSettledRef,
    restoreFromBottomRef,
    cancelRestoreRef,
    stopScroll,
    showEarlier,
    expandNewerWindow,
    requestToLatest,
    onNewerRequested: holdForNewer
  })

  useTimelineReveal({
    viewport: scrollRef,
    groups: weightedGroups,
    hiddenCount,
    renderBudget,
    olderAvailable,
    expandWindow,
    sessionKey,
    revealBudget: budget => setRenderBudget(current => Math.max(current, budget)),
    prepare: () => {
      cancelRestoreRef.current?.()
      applyRestoreRef.current = null
      restoreFromBottomRef.current = null
      loadSettledRef.current = true
      stopScroll()
    }
  })

  useLayoutEffect(() => {
    const el = scrollRef.current
    const restoreFromBottom = restoreFromBottomRef.current
    // A reveal with an unchanged window belongs to the restore effect, which applies the target
    // itself (on its first settle frame for a kept-alive reveal, so the commit reads no layout).
    const previousWindow = el ? committedWindowByViewport.get(el) : undefined
    const windowUnchanged = previousWindow?.budget === renderBudget && previousWindow.signature === structuralSignature

    if (el) {
      committedWindowByViewport.set(el, { budget: renderBudget, signature: structuralSignature })
    }

    if (windowCommitRef.current === structuralSignature) {
      return
    }

    windowCommitRef.current = null

    // Apply load intent in the commit, without spending an unchanged anchor.
    if (
      paneVisible &&
      !windowUnchanged &&
      (restoreFromBottom == null || liveScrollStateRef.current.kind === 'bottom')
    ) {
      applyRestoreRef.current?.()
    }

    if (
      el &&
      restoreFromBottom != null &&
      el.scrollHeight > (anchorHeightRef.current ?? 0) &&
      el.scrollHeight >= restoreFromBottom
    ) {
      el.scrollTop = el.scrollHeight - restoreFromBottom
      restoreFromBottomRef.current = null
      // Consuming a parked offset (clamped-exit) means the view just landed at
      // its real reading position — the load is settled from here on.
      loadSettledRef.current = true
    }
    // A logical page grows via the budget or the underlying store window.
  }, [scrollRef, renderBudget, structuralSignature, paneVisible])

  // Regrow toward a parked reading offset through the existing paging path.
  // Keep its target intact until reachable; exhaustion releases it at the
  // nearest available position rather than leaving restoration stuck forever.
  useLayoutEffect(() => {
    const el = scrollRef.current
    const restoreFromBottom = restoreFromBottomRef.current

    if (!el || restoreFromBottom == null || el.scrollHeight >= restoreFromBottom) {
      return
    }

    if (!paneVisible) {
      return
    }

    const action = resolveShowEarlierAction(hiddenCount, olderAvailable)

    if (!action || autoGrowPagesRef.current >= PARKED_OFFSET_MAX_PAGES) {
      releaseParkedRestore()

      return
    }

    if (windowRequestRef.current) {
      return
    }

    if (action === 'window') {
      void growWindow()
    } else {
      autoGrowPagesRef.current += 1
      startTransition(() => setRenderBudget(budget => growBudget(budget, RENDER_BUDGET)))
    }
  }, [
    restoreGrowTick,
    scrollRef,
    renderBudget,
    groups.length,
    hiddenCount,
    olderAvailable,
    growBudget,
    growWindow,
    paneVisible,
    releaseParkedRestore,
    setRenderBudget
  ])

  const turns = useTurnWindow({ keys: pageKeys, viewport: scrollRef, content: contentRef, paneVisible, sessionKey })
  const rows = useMemo(() => {
    const rendered = []
    let marker = null
    let next = 0
    for (const { index, gap } of turns) {
      const key = pageKeys[index]
      if (gap) {
        const skipped = firstMessageIndex(groups[hiddenCount + index]) - firstMessageIndex(groups[hiddenCount + next])
        rendered.push(
          <div
            aria-hidden="true"
            className="shrink-0"
            data-skipped-messages={skipped}
            data-slot="aui_turn-spacer"
            key={`gap:${key}`}
            style={{ height: gap }}
          />
        )
      }
      next = index + 1
      if (index === branch.visibleIndex) {
        marker = rendered.length
      }
      rendered.push(
        <TurnRow
          components={components}
          group={groups[hiddenCount + index]}
          key={key}
          resetKey={structuralSignature}
          tailRef={index === pageKeys.length - 1 ? tailRef : undefined}
        />
      )
    }
    return spliceBranchForkMarker(
      rendered,
      branch.fork,
      branch.visibleIndex === pageKeys.length ? rendered.length : marker
    )
  }, [branch.fork, branch.visibleIndex, components, groups, hiddenCount, pageKeys, turns, structuralSignature, tailRef])
  const followingBottom = isAtBottom && !isHistorical
  const promptEdgeRef = useRef<HTMLDivElement>(null)
  const wheelShieldRef = useRef<HTMLDivElement>(null)
  const releaseBusy = () => isScrollbackReleaseBusy(loadSettledRef, restoreFromBottomRef, windowRequestRef, scrollRef)
  useScrollbackRelease({
    followingBottom,
    isBusy: releaseBusy,
    paneBudget: RENDER_BUDGET,
    paneVisible,
    renderBudget,
    setRenderBudget
  })
  useMessagesBelow({ contentRef, scrollRef, isAtBottom, paneVisible, rows, sessionKey, sessionId: scrollSessionId })
  useStickyPromptClip({ contentRef, edgeRef: promptEdgeRef, scrollRef, paneVisible, rows })
  useWheelScrollHoverRest({ shieldRef: wheelShieldRef, scrollRef, paneVisible })

  return (
    <div
      className="relative min-h-0 max-w-full overflow-hidden contain-[layout_paint]"
      style={
        {
          height: clampToComposer ? 'var(--thread-viewport-height)' : '100%',
          ...(secondaryWindow ? { '--sticky-human-top': SECONDARY_TITLEBAR_GAP } : {})
        } as CSSProperties
      }
    >
      {secondaryWindow && <SecondaryTitlebarStrip />}
      <div
        className="size-full overflow-x-hidden overflow-y-auto overscroll-contain"
        data-following={followingBottom ? 'true' : 'false'}
        data-slot="aui_thread-viewport"
        ref={scrollRef as React.RefCallback<HTMLDivElement>}
      >
        <div
          className={cn(
            'relative mx-auto flex min-h-full w-full max-w-(--composer-width) min-w-0 flex-col px-6',
            renderEmpty ? 'py-8' : threadContentTopPad
          )}
          data-slot="aui_thread-content"
          ref={contentRef as React.RefCallback<HTMLDivElement>}
        >
          <TranscriptEdgeButton
            label={t.assistant.thread.showEarlier}
            marginClass="mb-(--conversation-turn-gap)"
            onClick={showEarlier}
            visible={!renderEmpty && (hiddenCount > 0 || olderAvailable)}
          />
          <BranchForkMarker fork={branch.fork} visible={renderEmpty} />
          {renderEmpty ? (
            <div className="grid flex-1 grid-rows-[minmax(0,1fr)_auto] gap-(--conversation-turn-gap)">
              {emptyPlaceholder}
            </div>
          ) : (
            <TranscriptRowKeysContext value={rowKeyLedger}>{rows}</TranscriptRowKeysContext>
          )}
          <TranscriptEdgeButton
            label={t.assistant.thread.showNewer}
            marginClass="mt-(--conversation-turn-gap)"
            onClick={showNewer}
            visible={!renderEmpty && isHistorical && newerAvailable}
          />
          <PendingApprovalStack />
          {!renderEmpty && loadingIndicator}
          <ThreadComposerClearance clearanceRef={clearanceRef} visible={!renderEmpty && Boolean(clampToComposer)} />
          <div
            aria-hidden="true"
            className="pointer-events-none z-30 hidden"
            data-slot="aui_wheel-scroll-shield"
            ref={wheelShieldRef}
          />
        </div>
      </div>
      <div aria-hidden="true" className="hidden" data-slot="aui_sticky-prompt-edge" ref={promptEdgeRef} />
    </div>
  )
}

export const ThreadMessageList = memo(ThreadMessageListInner)
