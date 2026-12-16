export interface LocalSessionRevision {
  maxRowId: number
  messageCount: number
  profile: string
  revision: number
  rowCount: number
  sessionId: string
}

export interface LocalTranscriptReadRequest {
  /** Opaque handle to a previous SQLite display page, not the older-history cursor. */
  after?: string | null
  limit?: number
  profile?: null | string
  sessionId: string
  toolPreviewChars?: number
}

export interface LocalTranscriptReadResult<Page> {
  /** Null disables reuse; older preloads omitted this field. */
  cursor?: string | null
  /** When present, prepend the last `retained` rows of `from` to response.messages.
   *  Pagination (including returned) always describes the reconstructed page. */
  delta?: { from: string; retained: number }
  response: Page
  revision: LocalSessionRevision
}
