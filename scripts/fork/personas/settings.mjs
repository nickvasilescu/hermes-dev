import { readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { ensure, field } from './store.mjs'

export const stateDir = join(homedir(), '.local', 'state', 'hermes-computer')
export const socketPath = join(stateDir, 'owner.sock')
const kinds = new Set(['codex', 'claude', 'gemini', 'hermes', 'opencode', 'grok', 'check'])
function checkItems(items, key) {
  ensure(Array.isArray(items) && items.length <= 64, 'Invalid catalog')
  const ids = new Set()
  for (const entry of items) {
    ensure(/^[a-z0-9][a-z0-9_-]{0,39}$/.test(field(entry.id, 40)) && !ids.has(entry.id), 'Invalid or duplicate ID')
    ids.add(entry.id)
    field(entry.name, 80)
    ensure(isAbsolute(field(entry[key], 1024)), 'Use an absolute path')
  }
}
export function settings(raw, external = false) {
  // The complete catalog and all permitted models must fit alongside live state.
  ensure(Buffer.byteLength(JSON.stringify(raw)) <= 32768, 'Settings too large (32 KiB maximum)')
  const {
    computerId,
    projects,
    workers,
    bwrap,
    endpoint = null,
    port = 19451,
    concurrency = 2,
    timeoutMs = 3600000
  } = raw
  ensure(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(computerId), 'Invalid computer ID')
  ensure(
    !external
      ? !endpoint
      : typeof endpoint === 'string' &&
          /^https:\/\/[a-z0-9][a-z0-9-]{0,61}[a-z0-9]\.(?:web\.)?orgo\.dev\/mcp$/.test(endpoint),
    'Public mode requires both an Orgo URL and --public'
  )
  ensure(Number.isInteger(port) && port > 1024 && port <= 65535 && ![8790, 8793, 9119].includes(port), 'Invalid port')
  ensure(Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 4, 'Choose 1–4 workers')
  ensure(Number.isInteger(timeoutMs) && timeoutMs >= 1000 && timeoutMs <= 28800000, 'Invalid timeout')
  ensure(isAbsolute(bwrap), 'Set an absolute bubblewrap path')
  checkItems(projects, 'path')
  checkItems(workers, 'bin')
  for (const worker of workers) {
    ensure(kinds.has(worker.kind), 'Unsupported worker')
    ensure(
      Array.isArray(worker.models) &&
        worker.models.length <= 64 &&
        worker.models.every(m => typeof m === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:+\/-]{0,119}$/.test(m)),
      'Unsafe model ID'
    )
  }
  return {
    computerId,
    stateDir,
    projects,
    workers,
    bwrap,
    endpoint,
    host: external ? '0.0.0.0' : '127.0.0.1',
    port,
    concurrency,
    timeoutMs
  }
}
export function loadSettings() {
  const file = join(homedir(), '.config', 'hermes-computer', 'service.json')
  const st = statSync(file)
  ensure(st.isFile() && st.uid === process.getuid() && !(st.mode & 0o077), 'service.json must be private')
  return settings(JSON.parse(readFileSync(file, 'utf8')), process.argv.includes('--public'))
}
