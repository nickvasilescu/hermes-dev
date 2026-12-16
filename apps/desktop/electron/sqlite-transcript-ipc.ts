import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'

import { ipcMain } from 'electron'

import { codePointLength, sliceCodePoints } from './python-text'
import type {
  LocalSessionRevision,
  LocalTranscriptReadRequest,
  LocalTranscriptReadResult
} from './sqlite-transcript-types'
import { bridgeToolCallLabels } from './tool-call-labels'

const SAFE_PROFILE_RE = /^[a-zA-Z0-9._-]+$/
const CURSOR_VERSION = 'm1'
const CURSOR_LINEAGE_TAG_LEN = 32
const CONTENT_JSON_PREFIX = '\u0000json:'
const STEER_MARKER_LEAD = '[OUT-OF-BAND USER MESSAGE'
const MAX_CACHED_HANDLES = 6

const WHOLE_CARD_TOOL_NAMES = new Set([
  'edit_file',
  'patch',
  'write_file',
  'clarify',
  'todo',
  'todo_list',
  'image_generate',
  'delegate_task',
  'manage_connections',
  'setup_mcp',
  'manage_catalog',
  'set_theme',
  'setup_beat',
  'tool_call',
  'message_agent',
  'text_to_speech',
  'browser_take_screenshot',
  'vision_analyze',
  'web_search'
])

const GENERIC_LARGE_TEXT_TOOL_NAMES = new Set([
  'terminal',
  'execute_code',
  'read_file',
  'search_files',
  'list_files',
  'web_extract',
  'browser_exec',
  'browser_snapshot',
  'skill_view',
  'session_search'
])
const STEER_MARKER_CLOSE = '[/OUT-OF-BAND USER MESSAGE]'

const TOOL_PREVIEW_ENVELOPE_FAMILIES: Array<{
  bodyKeys: string[]
  names: Set<string>
  scalarKeys: string[]
}> = [
  {
    bodyKeys: ['output', 'stdout', 'stderr'],
    names: new Set(['terminal', 'execute_code']),
    scalarKeys: ['exit_code', 'success', 'ok', 'status', 'duration_s', 'duration_seconds']
  },
  {
    bodyKeys: ['content'],
    names: new Set(['read_file']),
    scalarKeys: ['total_lines', 'file_size', 'path', 'truncated', 'next_offset', 'is_binary']
  },
  {
    bodyKeys: ['matches_text', 'snapshot'],
    names: new Set(['search_files', 'browser_snapshot']),
    scalarKeys: ['total_count', 'count', 'truncated', 'url', 'title']
  }
]

interface DisplayPage {
  messages: Array<Record<string, unknown>>
  pagination: {
    has_more: boolean
    limit: number
    next_cursor: null | string
    offset: number
    order: 'latest'
    returned: number
  }
  profile: string
  session_id: string
}

interface SqliteStatement {
  all: (...params: unknown[]) => Array<Record<string, unknown>>
  get: (...params: unknown[]) => Record<string, unknown> | undefined
}

interface SqliteDatabase {
  close: () => void
  exec: (sql: string) => void
  prepare: (sql: string) => SqliteStatement
}

type DatabaseSyncCtor = new (path: string, options?: { readOnly?: boolean }) => SqliteDatabase

let cachedDatabaseSyncCtor: DatabaseSyncCtor | null | undefined

function loadDatabaseSync(): DatabaseSyncCtor | null {
  if (cachedDatabaseSyncCtor !== undefined) {
    return cachedDatabaseSyncCtor
  }

  try {
    const req = createRequire(import.meta.url)
    const mod = req('node:sqlite') as { DatabaseSync?: DatabaseSyncCtor }
    cachedDatabaseSyncCtor = typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null
  } catch {
    cachedDatabaseSyncCtor = null
  }

  return cachedDatabaseSyncCtor
}

interface CachedHandle {
  db: SqliteDatabase
  dev: number
  ino: number
}

const handleCache = new Map<string, CachedHandle>()

export function closeCachedSqliteHandles(): void {
  for (const entry of handleCache.values()) {
    try {
      entry.db.close()
    } catch {
      // ignore close errors on teardown
    }
  }

  handleCache.clear()
}

export function resolveLocalStateDbPath(
  hermesHome: string,
  profile?: null | string
): { dbPath: string; profileName: string } | null {
  const rawProfile = typeof profile === 'string' ? profile.trim() : ''

  if (!rawProfile || rawProfile === 'default') {
    return { dbPath: path.join(hermesHome, 'state.db'), profileName: 'default' }
  }

  if (rawProfile === '.' || rawProfile === '..' || !SAFE_PROFILE_RE.test(rawProfile)) {
    return null
  }

  const profilesRoot = path.resolve(hermesHome, 'profiles')
  const candidate = path.resolve(profilesRoot, rawProfile, 'state.db')

  if (!candidate.startsWith(`${profilesRoot}${path.sep}`)) {
    return null
  }

  return { dbPath: candidate, profileName: rawProfile }
}

function openReadOnlyDb(dbPath: string): SqliteDatabase | null {
  const DatabaseSync = loadDatabaseSync()

  if (!DatabaseSync) {
    return null
  }

  let stat: fs.Stats

  try {
    stat = fs.statSync(dbPath)
  } catch {
    return null
  }

  const existing = handleCache.get(dbPath)

  if (existing && existing.ino === stat.ino && existing.dev === stat.dev) {
    // LRU touch
    handleCache.delete(dbPath)
    handleCache.set(dbPath, existing)

    return existing.db
  }

  if (existing) {
    handleCache.delete(dbPath)

    try {
      existing.db.close()
    } catch {
      // ignore
    }
  }

  try {
    const db = new DatabaseSync(dbPath, { readOnly: true })
    db.exec('PRAGMA busy_timeout = 1000')
    handleCache.set(dbPath, { db, dev: stat.dev, ino: stat.ino })

    if (handleCache.size > MAX_CACHED_HANDLES) {
      const oldestKey = handleCache.keys().next().value

      if (oldestKey) {
        const oldest = handleCache.get(oldestKey)
        handleCache.delete(oldestKey)

        try {
          oldest?.db.close()
        } catch {
          // ignore
        }
      }
    }

    return db
  } catch {
    return null
  }
}

function encodeDisplayCursor(sessionId: string, position: number, durableId: number): string {
  const tag = createHash('sha256').update(sessionId, 'utf8').digest('hex').slice(0, CURSOR_LINEAGE_TAG_LEN)
  const payload = [CURSOR_VERSION, position, durableId, 'display', tag]

  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function tryParseJson(value: unknown): { ok: boolean; parsed: unknown } {
  if (typeof value !== 'string') {
    return { ok: true, parsed: value }
  }

  try {
    return { ok: true, parsed: JSON.parse(value) }
  } catch {
    return { ok: false, parsed: null }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function parseJsonRecord(raw: string): null | Record<string, unknown> {
  const parsed = tryParseJson(raw)

  return parsed.ok && isPlainRecord(parsed.parsed) ? parsed.parsed : null
}

const STD_STREAM_KEYS = new Set(['stdout', 'stderr'])

/** `_json_scalar_expr`: booleans and numbers whole, text cut to `max`, anything else dropped. */
function envelopeScalar(value: unknown, max: number): unknown {
  if (typeof value === 'string') {
    return sliceCodePoints(value, max)
  }

  return typeof value === 'boolean' || typeof value === 'number' ? value : undefined
}

/** A tool's JSON envelope cut to preview size, as `_json_envelope_preview_sql` cuts it: body fields
 *  capped (stdout/stderr share the budget when both are present), the error kept, and short scalar
 *  metadata carried whole. */
function sliceToolEnvelope(
  parsed: Record<string, unknown>,
  family: (typeof TOOL_PREVIEW_ENVELOPE_FAMILIES)[number],
  previewChars: number
): Record<string, unknown> {
  const sliced: Record<string, unknown> = {}

  const streamCap =
    typeof parsed.stdout === 'string' && typeof parsed.stderr === 'string'
      ? Math.max(Math.floor(previewChars / 2), 1)
      : previewChars

  for (const key of family.bodyKeys) {
    const val = parsed[key]

    if (typeof val === 'string') {
      sliced[key] = sliceCodePoints(val, STD_STREAM_KEYS.has(key) ? streamCap : previewChars)
    }
  }

  const keep = (key: string, max: number) => {
    const val = envelopeScalar(parsed[key], max)

    if (val !== undefined) {
      sliced[key] = val
    }
  }

  keep('error', previewChars)
  family.scalarKeys.forEach(key => keep(key, 256))

  return sliced
}

/** The preview Python's SQL builds for an eligible tool output (`tool_preview.py`). */
function toolOutputPreview(toolName: string, rawContent: string, previewChars: number): string {
  const family = TOOL_PREVIEW_ENVELOPE_FAMILIES.find(entry => entry.names.has(toolName))
  // SQLite's ltrim strips spaces only; non-JSON output falls through to raw-text truncation.
  const envelope = family && rawContent.replace(/^ +/, '').startsWith('{') ? parseJsonRecord(rawContent) : null

  return family && envelope && family.bodyKeys.some(key => typeof envelope[key] === 'string')
    ? JSON.stringify(sliceToolEnvelope(envelope, family, previewChars))
    : sliceCodePoints(rawContent, previewChars)
}

const DISPLAY_VISIBLE_FILTER = " AND COALESCE(json_extract(display_metadata, '$.model_only'), 0) = 0"
const CANDIDATE_VISIBLE_FILTER = " AND COALESCE(json_extract(candidate.display_metadata, '$.model_only'), 0) = 0"

function notLaterToolCopySql(alias: string): string {
  return (
    ` AND NOT (${alias}.role = 'tool' AND ${alias}.message_uid IS NOT NULL AND EXISTS (` +
    `SELECT 1 FROM messages AS original WHERE original.session_id = ${alias}.session_id ` +
    `AND original.timestamp = ${alias}.timestamp AND original.message_uid = ${alias}.message_uid ` +
    `AND original.role = 'tool' AND original.active = 0 AND original.compacted = 1 ` +
    `AND +original.display_order < ${alias}.display_order ` +
    `AND COALESCE(json_extract(original.display_metadata, '$.model_only'), 0) = 0))`
  )
}

const CANDIDATE_COPY_ORDER_SQL =
  `CASE WHEN candidate.display_kind = 'steer' ` +
  `THEN instr(COALESCE(candidate.content, ''), '${STEER_MARKER_LEAD}') = 0 ELSE 0 END, ` +
  `candidate.active DESC, candidate.id DESC`

// A delegate subagent, a `/branch` copy or a tool run owns its own transcript. Its marker counts only
// when it names the parent: compression copies model_config onto a continuation
// (`_is_explicit_fork_child_row`), so a copied marker must not hide one.
// Every term is COALESCEd: a NULL inside NOT (...) would silently drop the child from the check.
const OWN_TRANSCRIPT_FORK_SQL = (alias: string) =>
  `(COALESCE(${alias}.source, '') = 'tool' OR (COALESCE(json_valid(${alias}.model_config), 0) = 1 ` +
  `AND COALESCE(json_extract(${alias}.model_config, '$._delegate_from') = ${alias}.parent_session_id ` +
  `OR json_extract(${alias}.model_config, '$._branched_from') = ${alias}.parent_session_id, 0) = 1))`

/** Any other child (a compression continuation, a reset target, an unmarked continuation) can carry
 *  this chat's transcript forward, so the read goes to Python, which follows it. */
const REDIRECTING_CHILD_SQL = `SELECT 1 FROM sessions AS child WHERE child.parent_session_id = ? AND NOT ${OWN_TRANSCRIPT_FORK_SQL('child')} LIMIT 1`

function readSingleSegmentSessionMeta(
  db: SqliteDatabase,
  sessionId: string,
  expectedProfile: string
): { messageCount: number; revision: number } | null {
  const row = db
    .prepare(
      'SELECT id, parent_session_id, handoff_state, profile_name, transcript_revision, message_count, ' +
        `${OWN_TRANSCRIPT_FORK_SQL('self')} AS owns_transcript FROM sessions AS self WHERE id = ? LIMIT 1`
    )
    .get(sessionId)

  if (!row) {
    return null
  }

  // A continuation's lineage and handoff states need Python's lineage merge; a fork reads alone.
  if ((row.parent_session_id && !row.owns_transcript) || row.handoff_state) {
    return null
  }

  if (typeof row.profile_name === 'string' && row.profile_name && row.profile_name !== expectedProfile) {
    return null
  }

  if (db.prepare(REDIRECTING_CHILD_SQL).get(sessionId)) {
    return null
  }

  return {
    messageCount: typeof row.message_count === 'number' ? row.message_count : 0,
    revision: typeof row.transcript_revision === 'number' ? row.transcript_revision : 0
  }
}

/** Opens the profile's state.db read-only and runs `read` against it; null on any miss or error,
 *  which sends the caller to the Python HTTP path. */
function withSessionDb<T>(
  hermesHome: string,
  req: { profile?: null | string; sessionId: unknown },
  read: (db: SqliteDatabase, sessionId: string, profileName: string) => null | T
): null | T {
  const sessionId = typeof req.sessionId === 'string' ? req.sessionId.trim() : ''
  const resolved = sessionId ? resolveLocalStateDbPath(hermesHome, req.profile) : null
  const db = resolved ? openReadOnlyDb(resolved.dbPath) : null

  if (!db || !resolved) {
    return null
  }

  try {
    // Revision, lineage, slot selection, payloads and cursor must describe one WAL snapshot.
    db.exec('BEGIN')
    try {
      return read(db, sessionId, resolved.profileName)
    } finally {
      db.exec('ROLLBACK')
    }
  } catch {
    return null
  }
}

function readSessionRevision(db: SqliteDatabase, sessionId: string, profileName: string): LocalSessionRevision | null {
  const meta = readSingleSegmentSessionMeta(db, sessionId, profileName)

  if (!meta) {
    return null
  }

  const agg = db
    .prepare(
      'SELECT COALESCE(MAX(id), 0) AS max_row_id, COUNT(*) AS row_count ' +
        'FROM messages WHERE session_id = ? AND (active = 1 OR compacted = 1)'
    )
    .get(sessionId)

  return {
    maxRowId: typeof agg?.max_row_id === 'number' ? agg.max_row_id : 0,
    messageCount: meta.messageCount,
    profile: profileName,
    revision: meta.revision,
    rowCount: typeof agg?.row_count === 'number' ? agg.row_count : 0,
    sessionId
  }
}

export function readLocalSessionRevision(
  hermesHome: string,
  req: LocalTranscriptReadRequest
): LocalSessionRevision | null {
  return withSessionDb(hermesHome, req, (db, sessionId, profile) => {
    const revision = readSessionRevision(db, sessionId, profile)
    if (!req.after || !revision) {
      return revision
    }
    const base = pageProofs(db)?.get(req.after)
    return base && pageStillCurrent(db, revision, base) ? revision : null
  })
}

function extractSteerMarkerText(text: unknown): string | null {
  if (typeof text !== 'string' || !text) {
    return null
  }

  let start = text.indexOf(STEER_MARKER_LEAD)

  if (start === -1) {
    return null
  }

  const nl = text.indexOf('\n', start)
  start = nl !== -1 ? nl + 1 : start + STEER_MARKER_LEAD.length
  const end = text.indexOf(STEER_MARKER_CLOSE, start)

  if (end === -1) {
    return null
  }

  const extracted = text.slice(start, end).trim()

  return extracted || null
}

function contentNeedsPythonProjection(content: string, displayKind: string, role: unknown): boolean {
  if (!content) {
    return false
  }

  if (
    content.startsWith(CONTENT_JSON_PREFIX) ||
    content.trimStart().startsWith('[System:') ||
    content.includes('[CONTEXT COMPACTION')
  ) {
    return true
  }

  // Untyped failed-turn copy is typed in Python's _project_for_display.
  if (!displayKind && role === 'assistant' && content.startsWith('⚠️')) {
    return true
  }

  // Steer marker outside a typed steer row falls back to Python.
  return displayKind !== 'steer' && content.includes(STEER_MARKER_LEAD)
}

function rowNeedsPythonProjection(row: Record<string, unknown>, parsedMeta: unknown): boolean {
  const displayKind = typeof row.display_kind === 'string' ? row.display_kind : ''

  const withheldUserTurn =
    row.role === 'user' &&
    isPlainRecord(parsedMeta) &&
    ('withheld_prompt' in parsedMeta || 'content_refused' in parsedMeta || 'compaction' in parsedMeta)

  return (
    Boolean(row._compressed_summary) ||
    Boolean(row.codex_message_items) ||
    displayKind === 'content_refused' ||
    withheldUserTurn ||
    contentNeedsPythonProjection(typeof row.content === 'string' ? row.content : '', displayKind, row.role)
  )
}

const SLOT_COLUMNS =
  'chosen.id, chosen.display_order, chosen.display_identity, chosen.timestamp, chosen.token_count, ' +
  'chosen.finish_reason, chosen._compressed_summary, chosen.message_uid'
const PAYLOAD_COLUMNS =
  `${SLOT_COLUMNS}, chosen.role, chosen.content, chosen.api_content, chosen.tool_call_id, chosen.tool_calls, ` +
  'chosen.tool_name, chosen.reasoning, chosen.reasoning_content, chosen.reasoning_details, ' +
  'chosen.codex_reasoning_items, chosen.codex_message_items, chosen.display_kind, chosen.display_metadata'

const latestDisplayPageSql = (columns: string) =>
  'WITH page AS (' +
  '  SELECT display_order FROM messages ' +
  `  WHERE session_id = ? AND (active = 1 OR compacted = 1)${DISPLAY_VISIBLE_FILTER}${notLaterToolCopySql('messages')} ` +
  '  GROUP BY display_order ORDER BY display_order DESC LIMIT ?' +
  ') ' +
  `SELECT ${columns} ` +
  'FROM page ' +
  'JOIN messages AS chosen ON chosen.id = (' +
  '  SELECT candidate.id FROM messages AS candidate ' +
  '  WHERE candidate.session_id = ? AND candidate.display_order = page.display_order ' +
  `    AND (candidate.active = 1 OR candidate.compacted = 1)${CANDIDATE_VISIBLE_FILTER}${notLaterToolCopySql('candidate')} ` +
  `  ORDER BY ${CANDIDATE_COPY_ORDER_SQL} LIMIT 1` +
  ') ' +
  'ORDER BY page.display_order ASC'

const LATEST_DISPLAY_PAGE_SQL = latestDisplayPageSql(PAYLOAD_COLUMNS)
const LATEST_DISPLAY_SLOTS_SQL = latestDisplayPageSql(SLOT_COLUMNS)
const APPENDED_DISPLAY_ROWS_SQL =
  `SELECT ${PAYLOAD_COLUMNS} FROM messages AS chosen WHERE chosen.session_id = ? AND chosen.id > ? ` +
  'AND chosen.id IN (SELECT value FROM json_each(?)) ORDER BY chosen.display_order ASC'

interface DisplayPageContext {
  db: SqliteDatabase
  previewChecks: Map<unknown, PreviewCheck>
  sessionId: string
  toolPreviewChars: number
}

type PreviewCheck = { issuerId: unknown } | { media: boolean }

// `_eligibility_sql`'s two turn rules, per row: a terminal result delivered by a Bot Chat relay
// command stays whole, and so does any non-generic tool output whose turn later shows MEDIA:.
const ISSUING_ASSISTANT_SQL =
  "FROM messages WHERE session_id = ? AND id < ? AND role = 'assistant' ORDER BY id DESC LIMIT 1"
const RELAY_DELIVERY_RE = /-p .*chat.*-q.*message from/is
const MEDIA_LATER_IN_TURN_SQL =
  'SELECT 1 FROM messages AS pm WHERE pm.session_id = ? AND pm.id > ? AND pm.id < COALESCE((' +
  "SELECT nu.id FROM messages AS nu WHERE nu.session_id = ? AND nu.id > ? AND nu.role = 'user' " +
  "ORDER BY nu.id LIMIT 1), 9223372036854775807) AND pm.role = 'assistant' AND pm.content IS NOT NULL " +
  "AND instr(pm.content, 'MEDIA:') > 0 LIMIT 1"

type PreviewVerdict = 'python' | 'truncate' | 'whole'

function toolPreviewVerdict(row: Record<string, unknown>, page: DisplayPageContext): PreviewVerdict {
  const content = row.content
  const toolName = typeof row.tool_name === 'string' ? row.tool_name : ''

  if (
    row.role !== 'tool' ||
    typeof content !== 'string' ||
    page.toolPreviewChars <= 0 ||
    !toolName ||
    WHOLE_CARD_TOOL_NAMES.has(toolName) ||
    content.includes('MEDIA:') ||
    codePointLength(content) <= page.toolPreviewChars
  ) {
    return 'whole'
  }

  if (toolName === 'terminal' && row.tool_call_id !== null && row.tool_call_id !== undefined) {
    const issuer = page.db.prepare(`SELECT id, tool_calls ${ISSUING_ASSISTANT_SQL}`).get(page.sessionId, row.id)
    page.previewChecks.set(row.id, { issuerId: issuer?.id })

    // Only Python matches the relay command to the call that issued this result.
    if (typeof issuer?.tool_calls === 'string' && RELAY_DELIVERY_RE.test(issuer.tool_calls)) {
      return 'python'
    }
  }

  if (GENERIC_LARGE_TEXT_TOOL_NAMES.has(toolName)) {
    return 'truncate'
  }

  const mediaLater = Boolean(
    page.db.prepare(MEDIA_LATER_IN_TURN_SQL).get(page.sessionId, row.id, page.sessionId, row.id)
  )
  page.previewChecks.set(row.id, { media: mediaLater })

  return mediaLater ? 'whole' : 'truncate'
}

/** False when only Python can cut this row. */
function applyToolContentPreview(
  wire: Record<string, unknown>,
  row: Record<string, unknown>,
  page: DisplayPageContext
): boolean {
  const verdict = toolPreviewVerdict(row, page)

  if (verdict === 'truncate') {
    const content = String(row.content)

    wire.content = toolOutputPreview(String(row.tool_name), content, page.toolPreviewChars)
    wire.content_truncated = true
    wire.content_bytes = Buffer.byteLength(content, 'utf8')
    wire.content_chars = codePointLength(content)
  }

  return verdict !== 'python'
}

function assignPresent(wire: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== null && value !== undefined) {
    wire[key] = value
  }
}

/** Parses a JSON column into `wire[key]`; false when the column holds invalid JSON. */
function assignJsonColumn(wire: Record<string, unknown>, key: string, raw: unknown): boolean {
  if (!raw) {
    return true
  }

  const parsed = tryParseJson(raw)

  if (parsed.ok) {
    wire[key] = parsed.parsed
  }

  return parsed.ok
}

function applySteerDisplay(wire: Record<string, unknown>, row: Record<string, unknown>): void {
  if (row.role !== 'user' || row.display_kind !== 'steer') {
    return
  }

  const steerText = extractSteerMarkerText(row.content) ?? extractSteerMarkerText(row.api_content)

  if (steerText) {
    wire.display_content = steerText
  }
}

/** False when only Python can label one of the row's bridged calls. */
function applyToolCalls(wire: Record<string, unknown>, toolCalls: unknown): boolean {
  if (toolCalls === null || toolCalls === undefined) {
    return true
  }

  wire.tool_calls = toolCalls
  const { exact, labels } = bridgeToolCallLabels(toolCalls)

  if (labels) {
    wire.tool_call_labels = labels
  }

  return exact
}

/** One display row in the wire shape Python's message page returns; null when the row needs
 *  Python's projection (or holds invalid JSON), which sends the whole page to the HTTP path. */
function projectDisplayRow(row: Record<string, unknown>, page: DisplayPageContext): null | Record<string, unknown> {
  const toolCalls = row.tool_calls ? tryParseJson(row.tool_calls) : { ok: true, parsed: null }
  const meta = row.display_metadata ? tryParseJson(row.display_metadata) : { ok: true, parsed: null }

  if (!toolCalls.ok || !meta.ok || rowNeedsPythonProjection(row, meta.parsed)) {
    return null
  }

  const wire: Record<string, unknown> = {
    content: row.content ?? null,
    id: row.id,
    role: row.role,
    row_id: row.id,
    timestamp: row.timestamp
  }

  if (!applyToolContentPreview(wire, row, page) || !applyToolCalls(wire, toolCalls.parsed)) {
    return null
  }

  applySteerDisplay(wire, row)
  assignPresent(wire, 'tool_call_id', row.tool_call_id)
  assignPresent(wire, 'tool_name', row.tool_name)
  assignPresent(wire, 'token_count', row.token_count)
  assignPresent(wire, 'finish_reason', row.finish_reason)
  assignPresent(wire, 'reasoning', row.reasoning ?? row.reasoning_content)

  if (
    !assignJsonColumn(wire, 'reasoning_details', row.reasoning_details) ||
    !assignJsonColumn(wire, 'codex_reasoning_items', row.codex_reasoning_items)
  ) {
    return null
  }

  if (row.display_kind) {
    wire.display_kind = row.display_kind
  }

  assignPresent(wire, 'display_metadata', meta.parsed)

  return wire
}

function projectDisplayRows(
  rows: Array<Record<string, unknown>>,
  page: DisplayPageContext
): Array<Record<string, unknown>> | null {
  const projected: Array<Record<string, unknown>> = []

  for (const row of rows) {
    const wire = projectDisplayRow(row, page)

    if (!wire) {
      return null
    }

    projected.push(wire)
  }

  return projected
}

/** Legacy rows missing display_order fall back to Python's backfill path. */
function hasUnorderedDisplayRows(db: SqliteDatabase, sessionId: string): boolean {
  return Boolean(
    db
      .prepare(
        'SELECT 1 FROM messages WHERE session_id = ? AND (active = 1 OR compacted = 1) ' +
          'AND (display_order IS NULL OR display_identity IS NULL) LIMIT 1'
      )
      .get(sessionId)
  )
}

/** The cursor for the page older than `oldest`, keyed on its display slot's first durable row. */
function olderPageCursor(db: SqliteDatabase, sessionId: string, oldest: Record<string, unknown>): string {
  let durableId = Number(oldest.id)
  const identity = oldest.display_identity

  // The identity column holds BLOBs, which node:sqlite reads as Uint8Array.
  if ((typeof identity === 'string' || identity instanceof Uint8Array) && identity.length > 0) {
    const firstRow = db
      .prepare('SELECT MIN(id) AS first_id FROM messages WHERE session_id = ? AND display_identity = ?')
      .get(sessionId, identity)

    if (typeof firstRow?.first_id === 'number' && firstRow.first_id > 0) {
      durableId = firstRow.first_id
    }
  }

  return encodeDisplayCursor(sessionId, Number(oldest.display_order), durableId)
}

interface PageProof {
  cursor: string
  dataVersion: unknown
  limit: number
  olderCursor: string | null
  previewChecks: Map<unknown, PreviewCheck>
  revision: LocalSessionRevision
  slots: string[]
  toolPreviewChars: number
}

// Keep only small slot witnesses, never message bodies. Reopening/replacing the DB
// drops its proofs, and a renderer can only name a page main actually served.
type PageProofs = Map<string, PageProof>
const proofs = new WeakMap<SqliteDatabase, { schemaVersion: number; entries: PageProofs | null }>()
const MAX_PAGE_PROOFS = 32

function slotStamp(row: Record<string, unknown>): string {
  // The revision triggers cover the payload columns but not these wire fields.
  const identity = row.display_identity
  return JSON.stringify([
    row.id,
    row.display_order,
    row.message_uid,
    row.timestamp,
    row.token_count,
    row.finish_reason,
    row._compressed_summary,
    identity instanceof Uint8Array ? Buffer.from(identity).toString('hex') : identity
  ])
}

function rememberPage(entries: PageProofs, proof: PageProof): void {
  entries.set(proof.cursor, proof)
  if (entries.size > MAX_PAGE_PROOFS) {
    entries.delete(entries.keys().next().value!)
  }
}

function pageProofs(db: SqliteDatabase): PageProofs | null {
  // A migration can drop, rewrite and recreate the triggers between two reads.
  // Even if both clocks exist now, proofs from the earlier schema cannot stand.
  const schemaVersion = db.prepare('PRAGMA schema_version').get()?.schema_version
  if (typeof schemaVersion !== 'number') {
    return null
  }
  const cached = proofs.get(db)
  if (cached?.schemaVersion === schemaVersion) {
    return cached.entries
  }

  // Older schemas may have transcript_revision but no display rewrite clock.
  const triggers = db
    .prepare(
      "SELECT count(*) AS n FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = 'messages' " +
        "AND name IN ('messages_transcript_revision_update', 'messages_display_revision_update')"
    )
    .get()
  const entries = triggers?.n === 2 ? new Map<string, PageProof>() : null
  proofs.set(db, { schemaVersion, entries })
  return entries
}

interface PageSelection {
  hasMore: boolean
  rows: Array<Record<string, unknown>>
  slots: Array<Record<string, unknown>>
  delta?: LocalTranscriptReadResult<DisplayPage>['delta']
}

function selectDisplayPage(db: SqliteDatabase, sessionId: string, limit: number, sql: string): PageSelection {
  const rawRows = db.prepare(sql).all(sessionId, limit + 1, sessionId)
  const hasMore = rawRows.length > limit
  const rows = hasMore ? rawRows.slice(-limit) : rawRows

  return { hasMore, rows, slots: rows }
}

// A preview can depend on a row outside the page, even a model-only one. The
// payload clock covers edits, but not a deleted issuer or a new MEDIA: reply.
function previewsStillMatch(
  page: DisplayPageContext,
  base: PageProof,
  retained: Array<Record<string, unknown>>
): boolean {
  const { db, sessionId } = page
  let issuer: SqliteStatement | undefined
  let media: SqliteStatement | undefined
  for (const { id } of retained) {
    const check = base.previewChecks.get(id)
    if (!check) {
      continue
    }
    if ('issuerId' in check) {
      issuer ??= db.prepare(`SELECT id ${ISSUING_ASSISTANT_SQL}`)
      if (issuer.get(sessionId, id)?.id !== check.issuerId) {
        return false
      }
    } else {
      media ??= db.prepare(MEDIA_LATER_IN_TURN_SQL)
      if (Boolean(media.get(sessionId, id, sessionId, id)) !== check.media) {
        return false
      }
    }
    page.previewChecks.set(id, check)
  }
  return true
}

function selectAppend(
  page: DisplayPageContext,
  revision: LocalSessionRevision,
  limit: number,
  base: PageProof
): PageSelection | null {
  const { db, sessionId, toolPreviewChars } = page
  const previous = base.revision
  if (
    previous.sessionId !== sessionId ||
    previous.profile !== revision.profile ||
    base.limit !== limit ||
    base.toolPreviewChars !== toolPreviewChars ||
    previous.revision !== revision.revision ||
    previous.maxRowId > revision.maxRowId ||
    previous.rowCount > revision.rowCount
  ) {
    return null
  }

  // A row id isn't a display position. Re-select only slot metadata using the same
  // grouping/copy rules as a cold read, then prove an exact suffix/prefix overlap.
  const selection = selectDisplayPage(db, sessionId, limit, LATEST_DISPLAY_SLOTS_SQL)
  const { slots } = selection
  const firstNew = slots.findIndex(row => Number(row.id) > previous.maxRowId)
  const retained = firstNew < 0 ? slots.length : firstNew
  const start = base.slots.length - retained
  const prefix = slots.slice(0, retained)
  if (
    !retained ||
    start < 0 ||
    (start > 0 && !selection.hasMore) ||
    prefix.some((row, i) => slotStamp(row) !== base.slots[start + i]) ||
    !previewsStillMatch(page, base, prefix)
  ) {
    return null
  }

  const appended = slots.slice(retained).map(row => row.id)
  const rows = appended.length
    ? db.prepare(APPENDED_DISPLAY_ROWS_SQL).all(sessionId, previous.maxRowId, JSON.stringify(appended))
    : []
  if (rows.length !== appended.length) {
    return null
  }

  return { ...selection, rows, delta: { from: base.cursor, retained } }
}

function pageStillCurrent(db: SqliteDatabase, revision: LocalSessionRevision, base: PageProof): boolean {
  const { sessionId } = revision
  if (
    sessionId !== base.revision.sessionId ||
    revision.profile !== base.revision.profile ||
    revision.maxRowId !== base.revision.maxRowId ||
    revision.rowCount !== base.revision.rowCount ||
    revision.revision !== base.revision.revision
  ) {
    return false
  }

  // data_version is comparable only on this same read-only handle. A write
  // anywhere else in state.db means we must check this page's slots again.
  const version = db.prepare('PRAGMA data_version').get()?.data_version
  if (version === base.dataVersion) {
    return true
  }
  if (hasUnorderedDisplayRows(db, sessionId)) {
    return false
  }
  const page = { db, sessionId, toolPreviewChars: base.toolPreviewChars, previewChecks: new Map() }
  const match = selectAppend(page, revision, base.limit, base)
  if (!match || match.slots.length !== base.slots.length) {
    return false
  }
  const older = match.hasMore ? olderPageCursor(db, sessionId, match.slots[0]) : null
  if (older !== base.olderCursor) {
    return false
  }
  base.dataVersion = version
  return true
}

function latestPageResult(
  revision: LocalSessionRevision,
  limit: number,
  messages: DisplayPage['messages'],
  olderCursor: string | null,
  cursor: string | null,
  delta?: PageSelection['delta']
): LocalTranscriptReadResult<DisplayPage> {
  return {
    cursor,
    delta,
    response: {
      messages,
      pagination: {
        has_more: olderCursor !== null,
        limit,
        next_cursor: olderCursor,
        offset: 0,
        order: 'latest',
        returned: messages.length + (delta?.retained ?? 0)
      },
      profile: revision.profile,
      session_id: revision.sessionId
    },
    revision
  }
}

function readLatestDisplayPage(
  db: SqliteDatabase,
  sessionId: string,
  profileName: string,
  limit: number,
  toolPreviewChars: number,
  after?: string | null
): LocalTranscriptReadResult<DisplayPage> | null {
  const revision = readSessionRevision(db, sessionId, profileName)

  if (!revision) {
    return null
  }

  const entries = pageProofs(db)
  const base = after ? entries?.get(after) : undefined
  // Polls and hover → click handoffs shouldn't churn the proof cache or read
  // payloads. On an unchanged DB even the display-slot scan is unnecessary.
  if (
    base &&
    base.limit === limit &&
    base.toolPreviewChars === toolPreviewChars &&
    pageStillCurrent(db, revision, base)
  ) {
    return latestPageResult(revision, limit, [], base.olderCursor, base.cursor, {
      from: base.cursor,
      retained: base.slots.length
    })
  }
  if (hasUnorderedDisplayRows(db, sessionId)) {
    return null
  }

  const page: DisplayPageContext = { db, sessionId, toolPreviewChars, previewChecks: new Map() }
  const append = base && selectAppend(page, revision, limit, base)
  if (!append) {
    page.previewChecks.clear()
  }
  const { delta, hasMore, slots, rows } = append ?? selectDisplayPage(db, sessionId, limit, LATEST_DISPLAY_PAGE_SQL)
  const projected = projectDisplayRows(rows, page)

  if (!projected) {
    return null
  }

  const olderCursor = hasMore ? olderPageCursor(db, sessionId, slots[0]) : null
  const cursor = entries && slots.length ? randomUUID() : null
  if (cursor && entries) {
    const stamps = delta && base ? [...base.slots.slice(-delta.retained), ...rows.map(slotStamp)] : slots.map(slotStamp)
    rememberPage(entries, {
      cursor,
      dataVersion: db.prepare('PRAGMA data_version').get()?.data_version,
      limit,
      olderCursor,
      previewChecks: page.previewChecks,
      revision,
      slots: stamps,
      toolPreviewChars
    })
  }

  return latestPageResult(revision, limit, projected, olderCursor, cursor, delta)
}

export function readLocalLatestMessages(
  hermesHome: string,
  req: LocalTranscriptReadRequest
): LocalTranscriptReadResult<DisplayPage> | null {
  const limit = Math.max(1, Math.min(2000, Math.floor(req.limit ?? 500)))
  const previewChars =
    typeof req.toolPreviewChars === 'number' && req.toolPreviewChars > 0 ? Math.floor(req.toolPreviewChars) : 0

  return withSessionDb(hermesHome, req, (db, sessionId, profileName) =>
    readLatestDisplayPage(db, sessionId, profileName, limit, previewChars, req.after)
  )
}

export function registerSqliteTranscriptIpc(deps: { resolveHermesHome?: () => string } = {}): void {
  const getHome = () => deps.resolveHermesHome?.() || process.env.HERMES_HOME || path.join(os.homedir(), '.hermes')

  ipcMain.handle('hermes:sqliteTranscript:getLatestMessages', (_event, req: LocalTranscriptReadRequest) =>
    readLocalLatestMessages(getHome(), req)
  )

  ipcMain.handle('hermes:sqliteTranscript:getSessionRevision', (_event, req: LocalTranscriptReadRequest) =>
    readLocalSessionRevision(getHome(), req)
  )
}
