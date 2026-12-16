import { sessionShouldHaveTranscript } from '@/app/session/hooks/use-session-actions/utils'
import { sessionMatchesStoredId } from '@/store/session'
import type { SessionInfo } from '@/types/hermes'

import { routeSessionId } from '../routes'

import { isRouteSessionMismatch } from './route-session-state'
import { routedSessionIsLoading, type ThreadLoadingState, threadLoadingState } from './thread-loading'

export interface RoutedSessionViewInput {
  activeSessionId: null | string
  auxiliaryWindow: boolean
  awaitingResponse: boolean
  busy: boolean
  /** A gateway/profile context swap is in flight. */
  contextSwitching: boolean
  isPrimary: boolean
  lastVisibleIsUser: boolean
  messagesEmpty: boolean
  pathname: string
  resumeExhaustedSessionId: null | string
  selectedSessionId: null | string
  sessions: readonly SessionInfo[]
  setupChat: boolean
  transcriptStoredSessionId: null | string
}

export interface RoutedSessionView {
  isRoutedSessionView: boolean
  loadingSession: boolean
  /** The stored session the keep-alive pool shows, when the pool owns this surface's transcript. */
  pooledSessionId: null | string
  /** Whether this surface renders the keep-alive pool (the primary chat of a main window). */
  primaryPool: boolean
  resumeExhausted: boolean
  routedHasHistory: boolean
  routedSessionId: null | string
  routeSessionMismatch: boolean
  /** The surface-level runtime stands down: the pool slot (or a mismatched route) owns the messages. */
  suppressMessages: boolean
  threadLoading: ThreadLoadingState | undefined
}

/** What a chat surface shows for its route: which session, whether it is still loading, and
 *  whether the keep-alive pool owns the transcript. Pure, so ChatView derives it in render and
 *  the swap reads the same frame the route changes. */
export function deriveRoutedSessionView(input: RoutedSessionViewInput): RoutedSessionView {
  const { activeSessionId, isPrimary, messagesEmpty, selectedSessionId, sessions } = input
  // A tile IS its session — no route involved, never "mismatched".
  const routedSessionId = isPrimary ? routeSessionId(input.pathname) : selectedSessionId
  const isRoutedSessionView = Boolean(routedSessionId)

  // The URL points at a session the store hasn't loaded yet (sidebar / cmd-K /
  // direct nav). Derived in render so the swap reads instantly: the same frame
  // the id changes we drop the old transcript and show the loader, instead of
  // waiting for the resume effect (which paints a frame later) to clear them.
  const routeSessionMismatch =
    isPrimary &&
    isRouteSessionMismatch(routedSessionId, selectedSessionId, sessions, {
      activeRuntimeId: activeSessionId,
      contextSwitching: input.contextSwitching,
      messagesEmpty,
      transcriptStoredSessionId: input.transcriptStoredSessionId
    })

  // resumeExhausted: the bounded auto-retry in use-route-resume gave up on this
  // routed session (gateway RPC + REST fallback failed through every attempt).
  // Suppress the loader and show an explicit error + manual Retry instead of
  // spinning forever. Gated on the route matching so a stale latch from another
  // session can't blank the current one.
  const resumeExhausted = isPrimary && isRoutedSessionView && input.resumeExhaustedSessionId === routedSessionId

  const routedHasHistory = Boolean(
    routedSessionId &&
    sessions.some(session => sessionMatchesStoredId(session, routedSessionId) && sessionShouldHaveTranscript(session))
  )

  // Session is still loading if the route references a session we haven't
  // resumed yet. Brand-new routed drafts are empty on purpose once a runtime
  // is bound. A session the list already knows has history must keep the
  // loader up until a display-authoritative transcript arrives — including
  // the unproven warm-cache hold, where the runtime is bound but messages
  // are still suppressed.
  const loadingSession = routedSessionIsLoading({
    activeSessionId,
    knownHistory: routedHasHistory,
    messagesEmpty,
    resumeExhausted,
    routeSessionMismatch,
    routedSessionView: isRoutedSessionView
  })

  // The main window's primary chat keeps its recent transcripts mounted (keep-alive pool); the
  // setup chat and auxiliary windows render one plain thread.
  const primaryPool = isPrimary && !input.setupChat && !input.auxiliaryWindow
  const pooledSessionId = primaryPool ? routedSessionId || selectedSessionId : null

  return {
    isRoutedSessionView,
    loadingSession,
    pooledSessionId,
    primaryPool,
    resumeExhausted,
    routedHasHistory,
    routedSessionId,
    routeSessionMismatch,
    suppressMessages: Boolean(pooledSessionId) || routeSessionMismatch,
    threadLoading: threadLoadingState(loadingSession, input.busy, input.awaitingResponse, input.lastVisibleIsUser)
  }
}
