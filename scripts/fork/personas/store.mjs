import { randomBytes, createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

export class Refused extends Error {}
export function ensure(condition, message = 'Not allowed') {
  if (!condition) throw new Refused(message)
}
export function field(value, max = 120) {
  ensure(
    typeof value === 'string' &&
      value.trim() &&
      value.length <= max &&
      !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value),
    'Check the text or its length'
  )
  return value.trim()
}
export function identifier(value) {
  ensure(typeof value === 'string' && /^[a-f0-9]{24}$/.test(value), 'Invalid identifier')
  return value
}
export const uid = () => randomBytes(12).toString('hex')
export const digest = s => createHash('sha256').update(s).digest('hex')
export function store({ stateDir, computerId }) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const st = statSync(stateDir)
  ensure(!(st.mode & 0o077) && st.uid === process.getuid(), 'State directory must be private')
  const db = new DatabaseSync(join(stateDir, 'hub.sqlite'))
  db.exec(`PRAGMA busy_timeout=2000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS machine(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS revocations(id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS personas(id TEXT PRIMARY KEY,name TEXT COLLATE NOCASE UNIQUE,projects TEXT,workers TEXT,hash TEXT UNIQUE,lastSeen INTEGER,task TEXT,needsHelp INTEGER DEFAULT 0);
    CREATE TABLE IF NOT EXISTS events(at INTEGER,personaId TEXT,text TEXT,jobId TEXT);
    CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,at INTEGER,"from" TEXT,"to" TEXT,text TEXT,kind TEXT, jobId TEXT,claimedAt INTEGER);
    CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,personaId TEXT,worker TEXT,model TEXT,project TEXT,title TEXT,prompt TEXT,after TEXT,status TEXT,createdAt INTEGER,updatedAt INTEGER,error TEXT,branch TEXT,worktree TEXT,output TEXT DEFAULT '',requestId TEXT, UNIQUE(personaId,requestId));
    CREATE INDEX IF NOT EXISTS messages_by_sender ON messages("from");
    CREATE TRIGGER IF NOT EXISTS trim_sender_history AFTER INSERT ON messages BEGIN
      DELETE FROM messages WHERE "from"=NEW."from" AND rowid <= (
        SELECT rowid FROM messages WHERE "from"=NEW."from" ORDER BY rowid DESC LIMIT 1 OFFSET 256
      );
    END;
    CREATE INDEX IF NOT EXISTS job_state ON jobs(status);
    CREATE INDEX IF NOT EXISTS jobs_by_persona ON jobs(personaId,createdAt);`)
  const one = (sql, ...args) => db.prepare(sql).get(...args)
  const all = (sql, ...args) => db.prepare(sql).all(...args)
  const run = (sql, ...args) => db.prepare(sql).run(...args)
  const machine = one('SELECT id FROM machine')
  if (!machine) run('INSERT INTO machine VALUES(?)', computerId)
  else if (machine.id !== computerId) {
    db.close()
    throw new Refused('Wrong computer')
  }
  const event = (personaId, text, jobId = null) => {
    run('INSERT INTO events VALUES(?,?,?,?)', Date.now(), personaId, text, jobId)
    run('DELETE FROM events WHERE rowid <= (SELECT max(rowid) FROM events)-2000')
  }
  return {
    one,
    all,
    run,
    event,
    close: () => {
      if (db.isOpen) db.close()
    }
  }
}
