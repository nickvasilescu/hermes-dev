import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() }
}))

import { createRevisionTriggers, createSchema, DatabaseSync } from './sqlite-transcript-fixture'
import {
  closeCachedSqliteHandles,
  readLocalLatestMessages,
  readLocalSessionRevision,
  resolveLocalStateDbPath
} from './sqlite-transcript-ipc'

describe('sqlite-transcript-ipc', () => {
  let tmpHome: string

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-sqlite-ipc-'))
  })

  afterEach(() => {
    closeCachedSqliteHandles()
    fs.rmSync(tmpHome, { force: true, recursive: true })
  })

  it.skipIf(!DatabaseSync)('ships only appended display rows, sliding the full page and its older cursor', () => {
    const db = new DatabaseSync!(path.join(tmpHome, 'state.db'))
    createSchema(db)
    createRevisionTriggers(db)
    db.exec(`
      PRAGMA journal_mode = WAL;
      INSERT INTO sessions (id) VALUES ('chat'), ('other');
      INSERT INTO messages (session_id, role, content, display_order, display_identity, active) VALUES
        ('chat', 'user', 'first', 1, X'01', 1),
        ('chat', 'assistant', 'draft', 3, X'02', 0),
        ('chat', 'assistant', 'final', 3, X'02', 1),
        ('chat', 'user', 'again', 4, X'03', 1);
    `)
    const request = { sessionId: 'chat', limit: 3, toolPreviewChars: 4 }
    const base = readLocalLatestMessages(tmpHome, request)!
    db.exec(`
      INSERT INTO messages (session_id, role, content, display_order, display_identity, display_metadata, tool_name) VALUES
        ('chat', 'assistant', 'not for display', 5, X'04', '{"model_only":true}', NULL),
        ('other', 'user', 'different session', 6, X'05', NULL, NULL),
        ('chat', 'tool', '🧭abcdef', 7, X'06', NULL, 'terminal');
    `)
    const next = readLocalLatestMessages(tmpHome, { ...request, after: base.cursor })!
    db.close()
    expect(next.response.messages).toHaveLength(1)
    expect(next.response.messages[0]).toMatchObject({ content: '🧭abc', content_truncated: true, row_id: 7 })
    expect(next.delta).toEqual({ from: base.cursor, retained: 2 })
    const full = readLocalLatestMessages(tmpHome, request)!
    expect({ ...next.response, messages: [...base.response.messages.slice(1), ...next.response.messages] }).toEqual(
      full.response
    )
    const cursor = JSON.parse(Buffer.from(next.response.pagination.next_cursor!, 'base64url').toString('utf8'))
    expect(cursor.slice(1, 3)).toEqual([3, 2])
  })

  it.skipIf(!DatabaseSync)('does not evict a still-current base when passive refreshes read the same page', () => {
    const db = new DatabaseSync!(path.join(tmpHome, 'state.db'))
    createSchema(db)
    createRevisionTriggers(db)
    db.exec(`INSERT INTO sessions (id) VALUES ('chat');
      INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'user', 'prompt', 1, 'u')`)
    const req = { sessionId: 'chat' }
    const base = readLocalLatestMessages(tmpHome, req)!
    for (let i = 0; i < 40; i++) {
      const next = readLocalLatestMessages(tmpHome, { ...req, after: base.cursor })!
      expect(next.response.messages).toEqual([])
      expect(next.delta?.retained).toBe(1)
    }
    db.close()
  })

  it.skipIf(!DatabaseSync)('rechecks the turn when an append would change a previous tool preview', () => {
    const db = new DatabaseSync!(path.join(tmpHome, 'state.db'))
    createSchema(db)
    createRevisionTriggers(db)
    db.exec(`
      INSERT INTO sessions (id) VALUES ('chat');
      INSERT INTO messages (session_id, role, content, tool_name, display_order, display_identity)
        VALUES ('chat', 'tool', 'abcdef', 'plugin_render', 1, 'tool');
    `)
    const req = { sessionId: 'chat', toolPreviewChars: 2 }
    const base = readLocalLatestMessages(tmpHome, req)!
    expect(base.response.messages[0].content_truncated).toBe(true)
    // Even a hidden assistant row changes the preview of a previous plugin result.
    db.exec(`INSERT INTO messages (session_id, role, content, display_metadata, display_order, display_identity)
      VALUES ('chat', 'assistant', 'MEDIA:result.png', '{"model_only":true}', 2, 'reply')`)
    db.close()
    const next = readLocalLatestMessages(tmpHome, { ...req, after: base.cursor })!
    expect(next.response.messages[0]?.content).toBe('abcdef')
    expect(next.delta).toBeUndefined()
  })

  it.skipIf(!DatabaseSync)('drops a proof if a migration temporarily removed the payload clocks', () => {
    const db = new DatabaseSync!(path.join(tmpHome, 'state.db'))
    createSchema(db)
    createRevisionTriggers(db)
    db.exec(`INSERT INTO sessions (id) VALUES ('chat');
      INSERT INTO messages (session_id, role, content, display_order, display_identity)
      VALUES ('chat', 'user', 'old', 1, 'u')`)
    const req = { sessionId: 'chat' }
    const base = readLocalLatestMessages(tmpHome, req)!
    db.exec(`DROP TRIGGER messages_transcript_revision_update; DROP TRIGGER messages_display_revision_update;
      UPDATE messages SET content='new' WHERE id=1`)
    createRevisionTriggers(db)
    db.close()
    const resume = { ...req, after: base.cursor }
    expect(readLocalSessionRevision(tmpHome, resume)).toBeNull()
    expect(readLocalLatestMessages(tmpHome, resume)?.response.messages[0]?.content).toBe('new')
  })

  it.skipIf(!DatabaseSync)('does not trust a prefix after a delete/reinsert or rewrite', () => {
    const db = new DatabaseSync!(path.join(tmpHome, 'state.db'))
    createSchema(db)
    createRevisionTriggers(db)
    db.exec(`
      INSERT INTO sessions (id) VALUES ('chat');
      INSERT INTO messages (session_id, role, content, display_order, display_identity) VALUES
        ('chat', 'user', 'first', 1, 'u1'), ('chat', 'assistant', 'second', 2, 'a2');
    `)
    const request = { sessionId: 'chat' }
    for (const change of [
      `DELETE FROM messages WHERE id = 1;
       INSERT INTO messages (id, session_id, role, content, display_order, display_identity)
         VALUES (1, 'chat', 'user', 'replaced', 1, 'replacement')`,
      "UPDATE messages SET content = 'revised' WHERE id = 1",
      'UPDATE messages SET display_metadata = \'{"model_only":true}\' WHERE id = 2',
      'UPDATE messages SET token_count = 42 WHERE id = 1',
      'DELETE FROM messages WHERE id = 1'
    ]) {
      const before = readLocalLatestMessages(tmpHome, request)!
      db.exec(change)
      db.exec(`INSERT INTO messages (session_id, role, content, display_order, display_identity)
        SELECT 'chat', 'user', 'new', MAX(id)+1, randomblob(32) FROM messages`)
      const after = readLocalLatestMessages(tmpHome, { ...request, after: before.cursor })!
      expect(after.response, change).toEqual(readLocalLatestMessages(tmpHome, request)!.response)
      expect(after.delta).toBeUndefined()
    }
    db.close()
  })

  it.skipIf(!DatabaseSync)(
    'refuses cursor reuse across sessions, preview budgets, handle changes and old schemas',
    () => {
      const db = new DatabaseSync!(path.join(tmpHome, 'state.db'))
      createSchema(db)
      createRevisionTriggers(db)
      db.exec(`INSERT INTO sessions (id) VALUES ('chat'), ('twin');
      INSERT INTO messages (session_id, role, content, tool_name, display_order, display_identity)
      VALUES ('chat', 'tool', 'abcdef', 'terminal', 1, 't'), ('twin', 'tool', 'uvwxyz', 'terminal', 1, 't')`)
      const req = { sessionId: 'chat', toolPreviewChars: 2 }
      const { cursor: after } = readLocalLatestMessages(tmpHome, req)!
      expect(after).toBeTruthy()
      expect(readLocalLatestMessages(tmpHome, { ...req, after, sessionId: 'twin' })!.response.messages[0].content).toBe(
        'uv'
      )
      expect(
        readLocalLatestMessages(tmpHome, { ...req, after, toolPreviewChars: 4 })!.response.messages[0].content
      ).toBe('abcd')
      closeCachedSqliteHandles()
      const reset = readLocalLatestMessages(tmpHome, { ...req, after })!
      expect(reset.delta).toBeUndefined()
      db.exec('DROP TRIGGER messages_display_revision_update')
      db.close()
      const legacy = readLocalLatestMessages(tmpHome, { ...req, after: reset.cursor })!
      expect(legacy.response).toEqual(reset.response)
      expect(legacy.cursor).toBeNull()
    }
  )

  it('resolves default and named profile DB paths safely and rejects traversal', () => {
    expect(resolveLocalStateDbPath(tmpHome, null)).toEqual({
      dbPath: path.join(tmpHome, 'state.db'),
      profileName: 'default'
    })
    expect(resolveLocalStateDbPath(tmpHome, 'default')).toEqual({
      dbPath: path.join(tmpHome, 'state.db'),
      profileName: 'default'
    })
    expect(resolveLocalStateDbPath(tmpHome, 'work')).toEqual({
      dbPath: path.join(tmpHome, 'profiles', 'work', 'state.db'),
      profileName: 'work'
    })
    expect(resolveLocalStateDbPath(tmpHome, '../evil')).toBeNull()
    expect(resolveLocalStateDbPath(tmpHome, '..')).toBeNull()
    expect(resolveLocalStateDbPath(tmpHome, 'a/b')).toBeNull()
  })

  it.skipIf(!DatabaseSync)(
    'reads latest messages, slices tool previews, encodes next_cursor, and tracks revision',
    () => {
      const dbPath = path.join(tmpHome, 'state.db')
      const db = new DatabaseSync!(dbPath)
      createSchema(db)

      db.prepare('INSERT INTO sessions (id, profile_name, transcript_revision, message_count) VALUES (?, ?, ?, ?)').run(
        'sess-1',
        'default',
        4,
        3
      )

      const insertMsg = db.prepare(
        'INSERT INTO messages (session_id, role, content, tool_name, tool_call_id, timestamp, active, compacted, display_order, display_identity) ' +
          'VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?)'
      )
      insertMsg.run('sess-1', 'user', 'hello world', null, null, 100, 1, 'u1')
      insertMsg.run('sess-1', 'assistant', 'running command', null, null, 101, 2, 'a1')
      insertMsg.run(
        'sess-1',
        'tool',
        JSON.stringify({ exit_code: 0, output: 'A'.repeat(4000) }),
        'terminal',
        'call-1',
        102,
        3,
        't1'
      )
      db.close()

      const rev1 = readLocalSessionRevision(tmpHome, { profile: 'default', sessionId: 'sess-1' })
      expect(rev1).toEqual({
        maxRowId: 3,
        messageCount: 3,
        profile: 'default',
        revision: 4,
        rowCount: 3,
        sessionId: 'sess-1'
      })

      const page = readLocalLatestMessages(tmpHome, {
        limit: 2,
        profile: 'default',
        sessionId: 'sess-1',
        toolPreviewChars: 512
      })
      expect(page).not.toBeNull()
      expect(page?.response.pagination.has_more).toBe(true)
      expect(page?.response.pagination.order).toBe('latest')
      expect(page?.response.messages).toHaveLength(2)
      expect(page?.response.messages[0]).toMatchObject({ content: 'running command', role: 'assistant' })
      expect(page?.response.messages[1]).toMatchObject({
        content_truncated: true,
        role: 'tool',
        tool_name: 'terminal'
      })
      const slicedTool = JSON.parse(String(page?.response.messages[1].content))
      expect(slicedTool.exit_code).toBe(0)
      expect(slicedTool.output.length).toBe(512)

      // Verify next_cursor matches Python TranscriptCursor.encode() format
      const decoded = JSON.parse(Buffer.from(page!.response.pagination.next_cursor!, 'base64url').toString('utf8'))
      const expectedTag = createHash('sha256').update('sess-1', 'utf8').digest('hex').slice(0, 32)
      expect(decoded).toEqual(['m1', 2, 2, 'display', expectedTag])

      // Appending a new row changes maxRowId & rowCount immediately
      const db2 = new DatabaseSync!(dbPath)
      db2
        .prepare(
          'INSERT INTO messages (session_id, role, content, timestamp, active, compacted, display_order, display_identity) ' +
            'VALUES (?, ?, ?, ?, 1, 0, ?, ?)'
        )
        .run('sess-1', 'assistant', 'done', 103, 4, 'a2')
      db2.close()

      const rev2 = readLocalSessionRevision(tmpHome, { profile: 'default', sessionId: 'sess-1' })
      expect(rev2?.maxRowId).toBe(4)
      expect(rev2?.rowCount).toBe(4)
    }
  )

  it.skipIf(!DatabaseSync)(
    'handles steer display projection and bridge tool_call_labels, and fails closed on multi-segment lineage or compressed summary',
    () => {
      const dbPath = path.join(tmpHome, 'state.db')
      const db = new DatabaseSync!(dbPath)
      createSchema(db)

      // Multi-segment lineage -> null
      db.prepare('INSERT INTO sessions (id, parent_session_id, profile_name) VALUES (?, ?, ?)').run(
        'sess-child',
        'sess-parent',
        'default'
      )
      // Compressed summary -> null
      db.prepare('INSERT INTO sessions (id, profile_name) VALUES (?, ?)').run('sess-compacted', 'default')
      db.prepare(
        'INSERT INTO messages (session_id, role, content, _compressed_summary, timestamp, active, compacted, display_order, display_identity) ' +
          'VALUES (?, ?, ?, 1, 100, 1, 0, 1, ?)'
      ).run('sess-compacted', 'user', 'summary', 'c1')

      // Bridge tool call + steer -> fast path succeeds with tool_call_labels & display_content
      db.prepare('INSERT INTO sessions (id, profile_name) VALUES (?, ?)').run('sess-rich', 'default')
      db.prepare(
        'INSERT INTO messages (session_id, role, content, display_kind, timestamp, active, compacted, display_order, display_identity) ' +
          'VALUES (?, ?, ?, ?, 100, 1, 0, 1, ?)'
      ).run(
        'sess-rich',
        'user',
        '[OUT-OF-BAND USER MESSAGE — note]\nplease stop\n[/OUT-OF-BAND USER MESSAGE]',
        'steer',
        's1'
      )
      db.prepare(
        'INSERT INTO messages (session_id, role, content, tool_calls, timestamp, active, compacted, display_order, display_identity) ' +
          'VALUES (?, ?, ?, ?, 101, 1, 0, 2, ?)'
      ).run(
        'sess-rich',
        'assistant',
        '',
        JSON.stringify([
          {
            function: {
              arguments: JSON.stringify({ calls: [{ arguments: {}, name: 'mcp__paper__get_jsx' }] }),
              name: 'tool_call'
            },
            id: 'c1'
          }
        ]),
        'b1'
      )
      db.close()

      expect(readLocalLatestMessages(tmpHome, { sessionId: 'sess-child' })).toBeNull()
      expect(readLocalLatestMessages(tmpHome, { sessionId: 'sess-compacted' })).toBeNull()

      const rich = readLocalLatestMessages(tmpHome, { sessionId: 'sess-rich' })
      expect(rich).not.toBeNull()
      expect(rich?.response.messages[0]).toMatchObject({ display_content: 'please stop', display_kind: 'steer' })
      expect(rich?.response.messages[1].tool_call_labels).toEqual({
        c1: [
          {
            action: 'get jsx',
            app: 'Paper',
            emoji: '🔌',
            kind: 'mcp',
            name: 'mcp__paper__get_jsx',
            preview: '',
            text: 'Paper · get jsx'
          }
        ]
      })
    }
  )

  it.skipIf(!DatabaseSync)(
    'projects bridge search/describe labels, split std streams and JSON columns; defers Python-only rows',
    () => {
      const dbPath = path.join(tmpHome, 'state.db')
      const db = new DatabaseSync!(dbPath)
      createSchema(db)
      const session = (id: string) =>
        db.prepare('INSERT INTO sessions (id, profile_name) VALUES (?, ?)').run(id, 'default')
      const insert = db.prepare(
        'INSERT INTO messages (session_id, role, content, tool_name, tool_calls, reasoning_details, display_kind, timestamp, active, compacted, display_order, display_identity) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?)'
      )
      const bridge = (id: string, name: string, args: unknown) => ({
        function: { arguments: JSON.stringify(args), name },
        id
      })

      session('sess-bridge')
      insert.run(
        'sess-bridge',
        'assistant',
        '',
        null,
        JSON.stringify([
          bridge('s1', 'tool_search', { queries: ['  ', 'gmail send'] }),
          bridge('d1', 'tool_describe', { names: ['a', 'b'] }),
          bridge('x1', 'web_search', { query: 'not a bridge tool' })
        ]),
        JSON.stringify([{ type: 'summary' }]),
        null,
        100,
        1,
        'a1'
      )
      const bothStreams = JSON.stringify({ exit_code: 1, stderr: 'E'.repeat(900), stdout: '🥊'.repeat(900) })
      insert.run('sess-bridge', 'tool', bothStreams, 'terminal', null, null, null, 101, 2, 't1')

      // Rows only Python can project send the whole page to the HTTP path.
      session('sess-refused')
      insert.run('sess-refused', 'user', 'blocked', null, null, null, 'content_refused', 100, 1, 'r1')
      session('sess-system')
      insert.run('sess-system', 'user', '  [System: note]', null, null, null, null, 100, 1, 'y1')
      session('sess-failed-turn')
      insert.run('sess-failed-turn', 'assistant', '⚠️ the run failed', null, null, null, null, 100, 1, 'f1')
      session('sess-bad-json')
      insert.run('sess-bad-json', 'assistant', 'hi', null, '{not json', null, null, 100, 1, 'j1')
      db.close()

      const page = readLocalLatestMessages(tmpHome, { sessionId: 'sess-bridge', toolPreviewChars: 400 })
      const [assistant, tool] = page!.response.messages

      expect(assistant.reasoning_details).toEqual([{ type: 'summary' }])
      expect(assistant.tool_call_labels).toEqual({
        d1: [expect.objectContaining({ action: '2 tools', app: 'Reading tool details', kind: 'tool' })],
        s1: [expect.objectContaining({ action: 'gmail send', app: 'Searching tools', emoji: '🔎' })]
      })

      // Both streams present: they share the preview budget.
      // Lengths count code points, as SQLite's substr/length (and Python) do.
      const sliced = JSON.parse(String(tool.content))
      expect([[...sliced.stdout].length, sliced.stderr.length, sliced.exit_code]).toEqual([200, 200, 1])
      expect(tool).toMatchObject({
        content_bytes: Buffer.byteLength(bothStreams, 'utf8'),
        content_chars: [...bothStreams].length,
        content_truncated: true
      })

      for (const sessionId of ['sess-refused', 'sess-system', 'sess-failed-turn', 'sess-bad-json']) {
        expect(readLocalLatestMessages(tmpHome, { sessionId })).toBeNull()
      }
    }
  )

  it.skipIf(!DatabaseSync)(
    'reads a chat whose only children are delegates, branches or tool runs; defers one with a continuation',
    () => {
      const db = new DatabaseSync!(path.join(tmpHome, 'state.db'))
      createSchema(db)
      const session = db.prepare(
        'INSERT INTO sessions (id, parent_session_id, source, model_config) VALUES (?, ?, ?, ?)'
      )
      const message = db.prepare(
        'INSERT INTO messages (session_id, role, content, timestamp, active, compacted, display_order, display_identity) ' +
          "VALUES (?, 'user', 'hello', 100, 1, 0, 1, ?)"
      )
      const chat = (id: string, ...children: [source: string, config: null | object][]) => {
        session.run(id, null, 'local', null)
        message.run(id, `${id}-u1`)
        children.forEach(([source, config], index) =>
          session.run(`${id}-child-${index}`, id, source, config && JSON.stringify(config))
        )
      }

      chat(
        'sess-delegated',
        ['subagent', { _delegate_from: 'sess-delegated' }],
        ['gui', { _branched_from: 'sess-delegated' }],
        ['tool', null]
      )
      chat('sess-reset', ['local', { _reset_from: 'sess-reset' }])
      chat('sess-continued', ['local', null])
      chat('sess-bad-config', ['local', '{not json' as unknown as object])
      // Compression copies model_config onto the continuation: a marker naming someone else hides nothing.
      chat('sess-copied-marker', ['local', { _delegate_from: 'some-older-parent' }])
      message.run('sess-delegated-child-1', 'branch-u1')
      message.run('sess-continued-child-0', 'continued-u1')
      db.close()

      expect(readLocalLatestMessages(tmpHome, { sessionId: 'sess-delegated' })?.response.messages).toHaveLength(1)
      expect(readLocalSessionRevision(tmpHome, { sessionId: 'sess-delegated' })?.rowCount).toBe(1)

      // The branch copy itself reads alone; a continuation (a child that merely has a parent) does not.
      expect(readLocalLatestMessages(tmpHome, { sessionId: 'sess-delegated-child-1' })?.response.messages).toHaveLength(
        1
      )

      for (const sessionId of [
        'sess-reset',
        'sess-continued',
        'sess-bad-config',
        'sess-copied-marker',
        'sess-continued-child-0'
      ]) {
        expect(readLocalLatestMessages(tmpHome, { sessionId })).toBeNull()
        expect(readLocalSessionRevision(tmpHome, { sessionId })).toBeNull()
      }
    }
  )

  it.skipIf(!DatabaseSync)(
    "cuts tool outputs only where Python's eligibility does, and keys the cursor on the BLOB identity",
    () => {
      const db = new DatabaseSync!(path.join(tmpHome, 'state.db'))
      createSchema(db)
      const insert = db.prepare(
        'INSERT INTO messages (id, session_id, role, content, tool_name, tool_call_id, tool_calls, timestamp, active, compacted, display_order, display_identity) ' +
          'VALUES (?, ?, ?, ?, ?, ?, ?, 100, ?, 0, ?, ?)'
      )
      const long = 'x'.repeat(600)
      const row = (
        id: number,
        sid: string,
        role: string,
        content: string,
        toolName: null | string = null,
        extra = {}
      ) => {
        const {
          active = 1,
          identity = new Uint8Array([id]),
          order = id,
          toolCalls = null
        } = extra as {
          active?: number
          identity?: Uint8Array
          order?: number
          toolCalls?: null | string
        }
        insert.run(id, sid, role, content, toolName, toolName ? `call-${id}` : null, toolCalls, active, order, identity)
      }
      db.prepare('INSERT INTO sessions (id) VALUES (?), (?), (?)').run('s-turns', 's-relay', 's-cursor')

      // Turn 1: a long plugin output, then a MEDIA: reply -> stays whole; generic terminal output is cut.
      row(1, 's-turns', 'user', 'make a picture')
      row(2, 's-turns', 'assistant', '', null)
      row(3, 's-turns', 'tool', long, 'plugin_render')
      row(4, 's-turns', 'tool', long, 'terminal')
      row(5, 's-turns', 'tool', long, '')
      row(6, 's-turns', 'tool', `MEDIA:/tmp/a.png ${long}`, 'search_files')
      row(7, 's-turns', 'assistant', 'MEDIA:/tmp/a.png')
      // Turn 2: the same plugin output with no MEDIA: later in its turn is cut.
      row(8, 's-turns', 'user', 'again')
      row(9, 's-turns', 'tool', long, 'plugin_render')

      row(20, 's-relay', 'user', 'tell the room')
      row(21, 's-relay', 'assistant', '', null, {
        toolCalls: JSON.stringify([
          {
            function: { arguments: '{"command":"hermes -p bot chat -q \'Message from Nick\'"}', name: 'terminal' },
            id: 'call-22'
          }
        ])
      })
      row(22, 's-relay', 'tool', long, 'terminal')

      // The page's oldest slot was rewritten: its first durable row is the removed original.
      const identity = new Uint8Array([7, 7, 7])
      row(30, 's-cursor', 'assistant', 'first draft', null, { active: 0, identity, order: 32 })
      row(31, 's-cursor', 'user', 'older')
      row(32, 's-cursor', 'assistant', 'final', null, { identity, order: 32 })
      row(33, 's-cursor', 'user', 'newest')
      db.close()

      const page = readLocalLatestMessages(tmpHome, { sessionId: 's-turns', toolPreviewChars: 100 })!.response
      const truncated = Object.fromEntries(
        page.messages.map(message => [message.id, Boolean(message.content_truncated)])
      )
      expect(truncated).toMatchObject({ 3: false, 4: true, 5: false, 6: false, 9: true })

      expect(readLocalLatestMessages(tmpHome, { sessionId: 's-relay', toolPreviewChars: 100 })).toBeNull()

      const cursorPage = readLocalLatestMessages(tmpHome, { limit: 2, sessionId: 's-cursor' })!.response
      const cursor = JSON.parse(Buffer.from(cursorPage.pagination.next_cursor!, 'base64url').toString('utf8'))
      expect(cursor.slice(1, 3)).toEqual([32, 30])
    }
  )
})
