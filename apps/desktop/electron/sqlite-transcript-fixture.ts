import { createRequire } from 'node:module'

const req = createRequire(import.meta.url)

function tryLoadDatabaseSync():
  | (new (
      dbPath: string,
      opts?: { readOnly?: boolean }
    ) => {
      close: () => void
      exec: (sql: string) => void
      prepare: (sql: string) => { run: (...args: unknown[]) => void }
    })
  | null {
  try {
    const mod = req('node:sqlite')
    return typeof mod?.DatabaseSync === 'function' ? mod.DatabaseSync : null
  } catch {
    return null
  }
}

export const DatabaseSync = tryLoadDatabaseSync()

export function createSchema(db: { exec: (sql: string) => void }): void {
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      parent_session_id TEXT,
      source TEXT,
      model_config TEXT,
      handoff_state TEXT,
      profile_name TEXT,
      transcript_revision INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER DEFAULT 0
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT,
      tool_call_id TEXT,
      tool_calls TEXT,
      tool_name TEXT,
      timestamp REAL,
      token_count INTEGER,
      finish_reason TEXT,
      reasoning TEXT,
      reasoning_content TEXT,
      reasoning_details TEXT,
      codex_reasoning_items TEXT,
      codex_message_items TEXT,
      _compressed_summary INTEGER DEFAULT 0,
      active INTEGER DEFAULT 1,
      compacted INTEGER DEFAULT 0,
      display_kind TEXT,
      display_metadata TEXT,
      display_identity TEXT,
      display_order INTEGER,
      message_uid TEXT,
      api_content TEXT
    );
  `)
}

// The two write-side clocks in persistence/sqlite/_schema_ddl.py cover payloads,
// not visibility, ordering, deletes or the choice of display copy.
export function createRevisionTriggers(db: { exec: (sql: string) => void }): void {
  db.exec(`
    CREATE TRIGGER messages_transcript_revision_update AFTER UPDATE OF
      role, content, api_content, tool_calls, tool_call_id, tool_name, reasoning, reasoning_content, reasoning_details
      ON messages BEGIN
      UPDATE sessions SET transcript_revision = transcript_revision + 1 WHERE id = new.session_id;
    END;
    CREATE TRIGGER messages_display_revision_update AFTER UPDATE OF
      codex_reasoning_items, codex_message_items, display_kind, display_metadata ON messages BEGIN
      UPDATE sessions SET transcript_revision = transcript_revision + 1 WHERE id = new.session_id;
    END;
  `)
}
