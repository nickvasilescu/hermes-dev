// @vitest-environment jsdom
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { clearTranscriptTailPaging, transcriptTailState } from '@/store/transcript-tail'
import { deferred } from '@/test/deferred'

import { createRevisionTriggers, createSchema, DatabaseSync } from '../../electron/sqlite-transcript-fixture'
import {
  closeCachedSqliteHandles,
  readLocalLatestMessages,
  readLocalSessionRevision
} from '../../electron/sqlite-transcript-ipc'
import type { LocalTranscriptReadRequest } from '../../electron/sqlite-transcript-types'

import { setApiRequestConnection, setApiRequestLocalMode, setApiRequestProfile } from './client'
import {
  clearLatestSessionMessagesPrefetch,
  getLatestSessionMessages,
  LATEST_SESSION_MESSAGES_LIMIT,
  TOOL_OUTPUT_PREVIEW_CHARS
} from './sessions'
import { isLocalTranscriptUnchanged } from './sqlite-transcript'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))

describe.skipIf(!DatabaseSync)('getLatestSessionMessages with a local SQLite writer', () => {
  let home: string
  let writer: InstanceType<NonNullable<typeof DatabaseSync>>
  const owner = { connectionId: 'local', profile: 'default' }
  const request = {
    sessionId: 'chat',
    limit: LATEST_SESSION_MESSAGES_LIMIT,
    toolPreviewChars: TOOL_OUTPUT_PREVIEW_CHARS
  }
  const api = vi.fn()
  const getLatestMessages = vi.fn(async (req: LocalTranscriptReadRequest) => readLocalLatestMessages(home, req))

  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'sqlite-renderer-'))
    writer = new DatabaseSync!(path.join(home, 'state.db'))
    createSchema(writer)
    createRevisionTriggers(writer)
    writer.exec("PRAGMA journal_mode=WAL; INSERT INTO sessions (id) VALUES ('chat')")
    Object.defineProperty(window, 'hermesDesktop', {
      configurable: true,
      value: {
        api,
        sqliteTranscript: {
          getLatestMessages,
          getSessionRevision: async (req: LocalTranscriptReadRequest) => readLocalSessionRevision(home, req)
        }
      }
    })
    setApiRequestConnection('local')
    setApiRequestLocalMode(true)
    setApiRequestProfile('default')
  })

  afterEach(() => {
    writer.close()
    closeCachedSqliteHandles()
    fs.rmSync(home, { force: true, recursive: true })
    clearLatestSessionMessagesPrefetch()
    clearTranscriptTailPaging()
    setApiRequestConnection(null)
    setApiRequestLocalMode(false)
    setApiRequestProfile(null)
    Reflect.deleteProperty(window, 'hermesDesktop')
    vi.clearAllMocks()
  })

  it('reuses verified rows across appends and records the reconstructed page for Show earlier', async () => {
    const insert =
      writer.prepare(`INSERT INTO messages (session_id, role, content, tool_name, display_order, display_identity)
      VALUES ('chat', 'tool', ?, 'terminal', ?, ?)`)
    for (let i = 1; i <= request.limit; i++) {
      insert.run('x'.repeat(8192), i, `tool-${i}`)
    }
    const initial = await getLatestSessionMessages('chat', owner)
    for (let i = 1; i <= 2; i++) {
      insert.run('y'.repeat(8192), request.limit + i, `new-${i}`)
      const merged = await getLatestSessionMessages('chat', owner)
      const full = readLocalLatestMessages(home, request)!
      const wire = (await getLatestMessages.mock.results.at(-1)!.value)!
      expect(wire.response.messages).toHaveLength(1)
      expect(JSON.stringify(wire).length).toBeLessThan(JSON.stringify(full).length / 20)
      expect(merged).toEqual(full.response)
      expect(merged.messages[0]).toBe(initial.messages[i])
      expect(transcriptTailState('chat', owner)?.nextCursor).toBe(full.response.pagination.next_cursor)
    }
    expect(api).not.toHaveBeenCalled()
  })

  it('does not skip warm refresh when display slots change without a payload revision', async () => {
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity) VALUES
      ('chat', 'user', 'hello', 1, 'u'), ('chat', 'assistant', 'world', 2, 'a')`)
    await getLatestSessionMessages('chat', owner)
    expect(await isLocalTranscriptUnchanged('chat', owner)).toBe(true)
    writer.exec('UPDATE messages SET display_order = 3 WHERE id = 1')
    expect(await isLocalTranscriptUnchanged('chat', owner)).toBe(false)
    expect((await getLatestSessionMessages('chat', owner)).messages.map(row => row.content)).toEqual(['world', 'hello'])
  })

  it('keeps a late read from regressing the cursor and the older-page boundary', async () => {
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity) VALUES
      ('chat', 'user', 'hello', 1, 'u')`)
    await getLatestSessionMessages('chat', owner)
    const barrier = deferred<void>()
    getLatestMessages.mockImplementationOnce(async req => {
      const earlier = readLocalLatestMessages(home, req)
      await barrier.promise
      return earlier
    })
    const pending = getLatestSessionMessages('chat', owner)
    writer.exec(`WITH RECURSIVE series(i) AS (SELECT 2 UNION ALL SELECT i+1 FROM series WHERE i <= ${request.limit})
      INSERT INTO messages (session_id, role, content, display_order, display_identity)
        SELECT 'chat', 'assistant', 'reply', i, i FROM series`)
    const newer = await getLatestSessionMessages('chat', owner)
    expect(newer.pagination?.has_more).toBe(true)
    barrier.resolve()
    expect((await pending).messages).toHaveLength(1)
    expect(transcriptTailState('chat', owner)?.nextCursor).toBe(newer.pagination?.next_cursor)
    expect(await isLocalTranscriptUnchanged('chat', owner)).toBe(true)
  })

  it('does not consult a local twin for an untagged remote primary', async () => {
    setApiRequestConnection(null)
    setApiRequestLocalMode(false)
    api.mockResolvedValueOnce({ session_id: 'chat', messages: [{ role: 'user', content: 'remote' }] })
    const page = await getLatestSessionMessages('chat')
    expect(page.messages[0]?.content).toBe('remote')
    expect(getLatestMessages).not.toHaveBeenCalled()
  })

  it('keeps implicit remote aliases on HTTP and isolates explicit local profiles sharing a session id', async () => {
    const dir = path.join(home, 'profiles', 'work')
    fs.mkdirSync(dir, { recursive: true })
    const work = new DatabaseSync!(path.join(dir, 'state.db'))
    createSchema(work)
    createRevisionTriggers(work)
    work.exec(`INSERT INTO sessions (id, profile_name) VALUES ('chat', 'work');
      INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'user', 'work', 1, 'u')`)
    work.close()
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'user', 'default', 1, 'u')`)
    const first = await getLatestSessionMessages('chat', owner)
    setApiRequestConnection(null)
    api.mockResolvedValueOnce({ session_id: 'chat', messages: [{ role: 'user', content: 'remote alias' }] })
    expect((await getLatestSessionMessages('chat', 'work')).messages[0].content).toBe('remote alias')
    const named = await getLatestSessionMessages('chat', { connectionId: 'local', profile: 'work' })
    expect(named.messages[0].content).toBe('work')
    expect((await getLatestSessionMessages('chat', owner)).messages[0]).toBe(first.messages[0])
    clearLatestSessionMessagesPrefetch()
    expect((await getLatestSessionMessages('chat', owner)).messages[0]).not.toBe(first.messages[0])
  })

  it('preserves the ambient HTTP route when an appended row needs Python projection', async () => {
    setApiRequestConnection(null)
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'user', 'hello', 1, 'u')`)
    await getLatestSessionMessages('chat')
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'assistant', '[System: internal]', 2, 'a')`)
    const projected = { session_id: 'chat', messages: [{ role: 'user', content: 'projected' }] }
    api.mockResolvedValueOnce(projected)
    expect(await getLatestSessionMessages('chat')).toEqual(projected)
    expect(getLatestMessages.mock.lastCall?.[0].after).toBeTruthy()
    expect(api).toHaveBeenCalledWith({
      path: `/api/sessions/chat/messages?limit=${request.limit}&order=latest&include_compacted=true&tool_preview_chars=${request.toolPreviewChars}`
    })
    expect(await isLocalTranscriptUnchanged('chat', owner)).toBe(false)
  })

  it('falls back as the original owner if the gateway switches during local IPC', async () => {
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'user', 'hello', 1, 'u')`)
    await getLatestSessionMessages('chat')
    writer.exec(`INSERT INTO sessions (id, parent_session_id) VALUES ('continuation', 'chat')`)
    api.mockResolvedValueOnce({ session_id: 'continuation', messages: [{ role: 'user', content: 'resolved' }] })
    const pending = getLatestSessionMessages('chat')
    setApiRequestConnection('other')
    setApiRequestProfile('different')
    const page = await pending
    expect(page.session_id).toBe('continuation')
    expect(api).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'local' }))
    expect(await isLocalTranscriptUnchanged('chat', owner)).toBe(false)
  })

  it('never returns an orphaned delta or reuses a page invalidated in flight', async () => {
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'user', 'hello', 1, 'u')`)
    await getLatestSessionMessages('chat', owner)
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'assistant', 'appended', 2, 'a')`)
    getLatestMessages.mockImplementationOnce(async req => {
      const result = readLocalLatestMessages(home, req)!
      return { ...result, delta: { from: 'stale', retained: 1 } }
    })
    const result = await getLatestSessionMessages('chat', owner)
    expect(result.messages.map(row => row.content)).toEqual(['hello', 'appended'])
    expect(getLatestMessages.mock.lastCall?.[0].after).toBeUndefined()
    const pending = getLatestSessionMessages('chat', owner)
    clearLatestSessionMessagesPrefetch()
    await pending
    expect(await isLocalTranscriptUnchanged('chat', owner)).toBe(false)
    expect(api).not.toHaveBeenCalled()
  })

  it('catches up from a settled hover seed when the writer committed before the click', async () => {
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'user', 'prompt', 1, 'u')`)
    const seed = await getLatestSessionMessages('chat', owner, { handoff: 'seed' })
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'assistant', 'reply', 2, 'a')`)
    const page = await getLatestSessionMessages('chat', owner, { handoff: 'consume' })
    expect(page.messages.map(row => row.content)).toEqual(['prompt', 'reply'])
    expect(page.messages[0]).toBe(seed.messages[0])
    expect(await isLocalTranscriptUnchanged('chat', owner)).toBe(true)
  })

  it('does not promote a speculative page to an already-rendered warm watermark', async () => {
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'user', 'hello', 1, 'u')`)
    await getLatestSessionMessages('chat', owner, { handoff: 'seed' })
    expect(await isLocalTranscriptUnchanged('chat', owner)).toBe(false)
    writer.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'assistant', 'changed', 2, 'a')`)
    const fresh = await getLatestSessionMessages('chat', owner)
    expect(await getLatestSessionMessages('chat', owner, { handoff: 'consume' })).toEqual(fresh)
    const seed = getLatestSessionMessages('chat', owner, { handoff: 'seed' })
    const consume = getLatestSessionMessages('chat', owner, { handoff: 'consume' })
    expect(await consume).toBe(await seed)
    expect(await isLocalTranscriptUnchanged('chat', owner)).toBe(true)
  })
})
