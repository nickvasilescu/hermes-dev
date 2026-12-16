import type { SessionMessagesResponse } from '@/types/hermes'

import type {
  LocalSessionRevision,
  LocalTranscriptReadRequest,
  LocalTranscriptReadResult
} from '../../electron/sqlite-transcript-types'

type LocalTranscriptScope =
  | null
  | string
  | undefined
  | {
      connectionId?: null | string
      profile?: null | string
    }

function localProfile(scope: LocalTranscriptScope): string | null {
  // An untagged legacy remote primary also has no registry connection id.
  return typeof scope === 'object' && scope?.connectionId === 'local' ? scope.profile?.trim() || 'default' : null
}

interface LocalSnapshot {
  cursor: string
  page: SessionMessagesResponse
  revision: LocalSessionRevision
  toolPreviewChars?: number
}

interface LocalRead {
  snapshot?: LocalSnapshot
  speculative?: boolean
  watermark?: LocalSessionRevision
}

interface LocalPageRequest {
  consume: () => void
  isCurrent: () => boolean
  page: Promise<SessionMessagesResponse | null>
  readonly resumable: boolean
}

// Raw persisted wire rows only, never runtime projections or gateway responses.
// Each new request owns a fresh entry; late completions only touch detached entries.
const MAX_LOCAL_PAGES = 12
const reads = new Map<string, LocalRead>()

function watermarkKey(sessionId: string, profile?: null | string): string {
  const normalizedProfile = typeof profile === 'string' && profile.trim() ? profile.trim() : 'default'

  return `${normalizedProfile}:${sessionId}`
}

function beginRead(key: string): LocalRead {
  const read = { snapshot: reads.get(key)?.snapshot }
  reads.delete(key)
  reads.set(key, read)
  if (reads.size > MAX_LOCAL_PAGES) {
    reads.delete(reads.keys().next().value!)
  }

  return read
}

function getSqliteBridge() {
  return typeof window !== 'undefined' ? window.hermesDesktop?.sqliteTranscript : undefined
}

/** The local SQLite read for a session's latest page, or null when this host has no local read
 *  (a remote connection, the browser host, no bridge). Null comes back synchronously so callers
 *  without a local read dispatch their HTTP request in the same tick, as before. */
export function tryLocalLatestSessionMessages(
  sessionId: string,
  scope: LocalTranscriptScope,
  options: { limit: number; toolPreviewChars: number; isolated?: boolean; speculative?: boolean }
): null | LocalPageRequest {
  const profile = localProfile(scope)
  const bridge = getSqliteBridge()

  if (!profile || !bridge?.getLatestMessages) {
    return null
  }

  const key = watermarkKey(sessionId, profile)
  // A passive/captured read can use a proven page but cannot certify what a
  // foreground runtime rendered, or invalidate a concurrent foreground read.
  const read: LocalRead = options.isolated ? { snapshot: reads.get(key)?.snapshot } : beginRead(key)
  read.speculative = options.speculative
  return {
    get resumable() {
      return Boolean(read.snapshot)
    },
    consume: () => {
      read.speculative = false
    },
    isCurrent: () => Boolean(options.isolated) || reads.get(key) === read,
    page: readLocalLatestPage(bridge.getLatestMessages, read, {
      limit: options.limit,
      profile,
      sessionId,
      toolPreviewChars: options.toolPreviewChars
    })
  }
}

function matchesRequest(
  request: LocalTranscriptReadRequest,
  { response, revision }: LocalTranscriptReadResult<SessionMessagesResponse>
): boolean {
  const profile = request.profile?.trim() || 'default'
  return (
    response.session_id === request.sessionId &&
    revision.sessionId === request.sessionId &&
    response.profile === profile &&
    revision.profile === profile
  )
}

function restorePage(
  request: LocalTranscriptReadRequest,
  base: LocalSnapshot | undefined,
  result: LocalTranscriptReadResult<SessionMessagesResponse>
): SessionMessagesResponse | null {
  const { delta, response, revision } = result
  if (!matchesRequest(request, result)) {
    return null
  }
  if (!delta) {
    return response
  }

  const { retained } = delta
  const { pagination, messages } = response
  if (
    !base ||
    delta.from !== base.cursor ||
    !Number.isSafeInteger(retained) ||
    retained <= 0 ||
    retained > base.page.messages.length ||
    pagination?.order !== 'latest' ||
    pagination.limit !== request.limit ||
    pagination.returned !== retained + messages.length ||
    pagination.returned > pagination.limit ||
    revision.revision !== base.revision.revision ||
    messages.some(row => !(Number(row.id) > base.revision.maxRowId))
  ) {
    return null
  }

  if (result.cursor === base.cursor && !messages.length && retained === base.page.messages.length) {
    return base.page
  }
  return { ...response, messages: [...base.page.messages.slice(-retained), ...messages] }
}

async function readLocalLatestPage(
  getLatestMessages: NonNullable<ReturnType<typeof getSqliteBridge>>['getLatestMessages'],
  read: LocalRead,
  request: LocalTranscriptReadRequest
): Promise<SessionMessagesResponse | null> {
  const cached = read.snapshot
  const base =
    cached && cached.toolPreviewChars === request.toolPreviewChars && cached.page.pagination?.limit === request.limit
      ? cached
      : undefined
  try {
    let result = await getLatestMessages(base ? { ...request, after: base.cursor } : request)
    let page = result && restorePage(request, base, result)
    if (result?.delta && !page) {
      result = await getLatestMessages(request)
      page = result && restorePage(request, undefined, result)
    }

    if (result && page) {
      read.watermark = result.cursor === null ? undefined : result.revision
      read.snapshot = result.cursor
        ? { cursor: result.cursor, page, revision: result.revision, toolPreviewChars: request.toolPreviewChars }
        : undefined
      return page
    }
  } catch {
    // A failed local read falls through to the gateway.
  }

  read.snapshot = undefined
  return null
}

/**
 * Checks whether the local SQLite transcript for `(sessionId, profile)` is
 * provably identical to the last persisted page we already rendered.
 * Fails closed (`false`) on remote connections, missing watermarks, or any
 * ambiguity (lineage changes, edits, new messages from CLI/Telegram/cron).
 */
export async function isLocalTranscriptUnchanged(sessionId: string, scope: LocalTranscriptScope): Promise<boolean> {
  const profile = localProfile(scope)
  const bridge = getSqliteBridge()

  if (!profile || !bridge?.getSessionRevision) {
    return false
  }

  const key = watermarkKey(sessionId, profile)
  const read = reads.get(key)
  if (!read?.watermark || read.speculative) {
    return false
  }

  const recorded = read.watermark
  try {
    const current = await bridge.getSessionRevision({ after: read.snapshot?.cursor, profile, sessionId })

    if (
      !current ||
      reads.get(key)?.watermark !== recorded ||
      current.sessionId !== sessionId ||
      current.profile !== recorded.profile
    ) {
      return false
    }

    return (
      current.revision === recorded.revision &&
      current.maxRowId === recorded.maxRowId &&
      current.rowCount === recorded.rowCount &&
      current.messageCount === recorded.messageCount
    )
  } catch {
    return false
  }
}

export function invalidateLocalTranscriptWatermark(sessionId: string, profile?: null | string): void {
  if (!sessionId) {
    return
  }

  if (profile !== undefined) {
    reads.delete(watermarkKey(sessionId, profile))

    return
  }

  for (const key of reads.keys()) {
    if (key.endsWith(`:${sessionId}`)) {
      reads.delete(key)
    }
  }
}

export function clearLocalTranscriptWatermarks(): void {
  reads.clear()
}
