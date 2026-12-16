import { isLocalTranscriptUnchanged } from '@/api/sqlite-transcript'
import type { SessionInfo } from '@/hermes'
import type { ChatMessage } from '@/lib/chat-messages'
import type { SessionProfileRoute } from '@/store/session-request-router'

import type { ClientSessionState } from '../../../types'

import { transcriptRestScope } from './provisional-transcript'
import {
  createPersistedDisplayTranscriptProvenance,
  hasPersistedDisplayTranscriptProvenance
} from './transcript-provenance'

interface WarmEntry {
  runtimeId: string
  state: ClientSessionState
}

/** The transcript a warm in-memory cache entry can paint at frame 0, before async profile
 *  resolution and gateway activation finish: only when the foreground is not already this
 *  session's runtime, no authoritative snapshot is pending, and the entry carries
 *  persisted-display authority for `storedSessionId` on the listed row's scope. An unproven
 *  warm cache can be a compressed runtime tail, so it keeps the loader (#73646). */
export function immediateWarmBindMessages(
  warmAtEntry: null | WarmEntry,
  context: {
    ambientConnectionId: string
    authoritativeSnapshot: unknown
    foregroundIsTarget: boolean
    listedStored: SessionInfo | undefined
    ownerRoute: SessionProfileRoute | undefined
    storedSessionId: string
  }
): ChatMessage[] | null {
  const { listedStored } = context

  if (!warmAtEntry || !listedStored || context.foregroundIsTarget || context.authoritativeSnapshot) {
    return null
  }

  const provenance = createPersistedDisplayTranscriptProvenance({
    lineageRootId: listedStored._lineage_root_id ?? null,
    scope: transcriptRestScope(context.ownerRoute, listedStored, context.ambientConnectionId),
    storedSessionId: context.storedSessionId
  })

  return hasPersistedDisplayTranscriptProvenance(warmAtEntry.state, provenance) ? warmAtEntry.state.messages : null
}

export interface LocalTranscriptRefreshPlan {
  /** The refresh was skipped and nothing is left to hydrate: the caller releases and stops. */
  done: boolean
  /** Fetch the persisted REST transcript. */
  fetchPersisted: boolean
  /** The cached transcript already IS the persisted display transcript. */
  persistedAccepted: boolean
}

/** Whether a warm resume can skip re-reading the persisted transcript: an idle session whose
 *  cached view is non-empty and whose local SQLite revision has not moved since it was cached.
 *  Anything live (a running or queued turn, a pending clarify) always refreshes. */
export async function planLocalTranscriptRefresh(input: {
  awaitingClarify: unknown
  cachedMessageCount: number
  expectedProvenance: unknown
  hydrationOwned: () => boolean
  inflight: unknown
  queued: unknown
  running: boolean
  scope: Parameters<typeof isLocalTranscriptUnchanged>[1]
  shouldRefresh: boolean
  storedSessionId: string
  suppressUnprovenWarm: boolean
}): Promise<LocalTranscriptRefreshPlan> {
  const idle = !input.running && !input.inflight && !input.queued && !input.awaitingClarify
  const skip =
    input.shouldRefresh &&
    idle &&
    !input.suppressUnprovenWarm &&
    input.cachedMessageCount > 0 &&
    (await isLocalTranscriptUnchanged(input.storedSessionId, input.scope))

  return {
    done: skip && !input.hydrationOwned(),
    fetchPersisted: input.shouldRefresh && !skip,
    persistedAccepted: skip && Boolean(input.expectedProvenance)
  }
}
