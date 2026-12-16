import { coordination } from './coordination.mjs'
import { jobs as scheduler, isOpen } from './jobs.mjs'
import { randomBytes } from 'node:crypto'
import { ensure, field, identifier, uid, store, digest } from './store.mjs'

function profile(row) {
  const { id, name, projects, workers, lastSeen, task, needsHelp, hash } = row
  const status = !hash ? 'revoked' : !lastSeen ? 'new' : Date.now() - lastSeen < 60000 ? 'active' : 'idle'
  return {
    id,
    name,
    projects: JSON.parse(projects),
    workers: JSON.parse(workers),
    lastSeen,
    task,
    needsHelp: !!needsHelp,
    status
  }
}
function allowlist(ids, items) {
  ensure(Array.isArray(ids) && ids.every(id => items.some(i => i.id === id)), 'Unknown permission')
  return JSON.stringify([...new Set(ids)])
}

const jsonBytes = value => Buffer.byteLength(JSON.stringify(value))
function preview(text, limit) {
  if (text == null || jsonBytes(text) <= limit) return text
  let remaining = limit - jsonBytes('…')
  let prefix = ''
  for (const char of text) {
    remaining -= jsonBytes(char) - 2 // exclude the JSON string quotes
    if (remaining < 0) break
    prefix += char
  }
  return prefix + '…'
}
function withHistory(view, history) {
  // Reserve room for the owner envelope. Keep all live identities and open jobs.
  let remaining = 199000 - jsonBytes(view)
  if (remaining < 0) {
    // Legacy databases can predate the grant budget. Omit whole sets, largest first,
    // so the fewest personas need a read-only view and no partial grants look authoritative.
    const candidates = view.personas.map((person, index) => {
      const compact = { ...person, projects: [], workers: [], grantsOmitted: true }
      return { index, compact, saved: jsonBytes(person) - jsonBytes(compact) }
    })
    for (const { index, compact, saved } of candidates.sort((a, b) => b.saved - a.saved)) {
      if (remaining >= 0 || saved <= 0) break
      view.personas[index] = compact
      remaining += saved
    }
  }
  ensure(remaining >= 0, 'Live snapshot exceeds the size limit')
  if (jsonBytes(history) <= remaining) {
    for (const [key, rows] of Object.entries(history)) view[key].push(...rows)
    return view
  }
  for (const message of history.messages) message.text = preview(message.text, 1200)
  // Round robin, newest first, so one noisy feed cannot displace all the others.
  while (Object.keys(history).length) {
    for (const [key, rows] of Object.entries(history)) {
      const next = rows.shift()
      const size = next && jsonBytes(next) + 1
      if (!next || size > remaining) delete history[key]
      else {
        view[key].push(next)
        remaining -= size
      }
    }
  }
  return view
}

export function createHub(config, runner) {
  const { computerId, endpoint = null } = config
  const projects = config.projects.map(({ id, name }) => ({ id, name }))
  const db = store(config)
  const { one, all, run, event } = db
  const revoking = new Set(all('SELECT id FROM revocations').map(row => row.id))
  const roster = () =>
    all('SELECT * FROM personas WHERE hash IS NOT NULL ORDER BY rowid')
      .filter(row => !revoking.has(row.id))
      .map(profile)
  // Retriable revocations are live state, even if neither write reached disk.
  const pending = () =>
    all(
      'SELECT * FROM personas WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid DESC',
      JSON.stringify([...revoking])
    ).map(row => ({ ...profile(row), status: 'revoked', revocationPending: true }))
  const revoked = () =>
    all('SELECT * FROM personas WHERE hash IS NULL ORDER BY rowid DESC LIMIT 16')
      .filter(row => !revoking.has(row.id))
      .map(row => ({ ...profile(row), revocationPending: false }))
  function active(id) {
    const row = one('SELECT * FROM personas WHERE id=? AND hash IS NOT NULL', identifier(id))
    ensure(row && !revoking.has(id), 'Unknown or revoked agent')
    return profile(row)
  }
  function authenticate(value) {
    if (typeof value !== 'string' || !/^hc_[a-f0-9]{64}$/.test(value)) return null
    const id = one('SELECT id FROM personas WHERE hash=?', digest(value))?.id
    return revoking.has(id) ? null : (id ?? null)
  }
  function issue(input, rotate = false) {
    const token = 'hc_' + randomBytes(32).toString('hex')
    const id = rotate ? active(input.id).id : uid()
    if (rotate) run('UPDATE personas SET hash=?,lastSeen=NULL,task=NULL,needsHelp=0 WHERE id=?', digest(token), id)
    else {
      const name = field(input.name, 40).normalize('NFKC')
      ensure(
        /^[\p{L}\p{N}][\p{L}\p{N} ._\-]{0,39}$/u.test(name) && !['owner', 'you', 'system'].includes(name.toLowerCase()),
        'Use a short agent name'
      )
      ensure(!one('SELECT 1 FROM personas WHERE name=?', name), 'That agent name is taken')
      const agents = all('SELECT projects,workers FROM personas WHERE hash IS NOT NULL')
      ensure(agents.length < 32, 'Active agent limit reached')
      const grants = {
        projects: allowlist(input.projects, projects),
        workers: allowlist(input.workers, runner.catalog())
      }
      const bytes = [...agents, grants].reduce(
        (n, row) => n + Buffer.byteLength(row.projects) + Buffer.byteLength(row.workers),
        0
      )
      ensure(bytes <= 65536, 'Active grant limit reached; select fewer projects or workers')
      run(
        'INSERT INTO personas(id,name,projects,workers,hash) VALUES (?,?,?,?,?)',
        id,
        name,
        grants.projects,
        grants.workers,
        digest(token)
      )
    }
    event(id, rotate ? 'Credential rotated' : 'Agent added')
    return { persona: active(id), token, endpoint }
  }
  const team = coordination(db, active)
  const jobs = scheduler(db, config, runner, active, revoking)
  function revoke({ id }) {
    ensure(one('SELECT 1 FROM personas WHERE id=?', identifier(id)), 'Unknown agent')
    // Deny immediately. Either write alone must keep the bearer blocked after restart.
    revoking.add(id)
    const failures = []
    let durable = false
    try {
      const intent = run('INSERT OR IGNORE INTO revocations VALUES (?)', id)
      ensure(intent.changes === 1 || one('SELECT 1 FROM revocations WHERE id=?', id))
      durable = true
    } catch {
      failures.push('revocation intent failed')
    }
    try {
      ensure(run('UPDATE personas SET hash=NULL,needsHelp=0,task=NULL WHERE id=?', id).changes === 1)
      durable = true
    } catch {
      failures.push('credential update failed')
    }
    const access = durable ? 'Access blocked' : 'Access blocked in memory only; the credential may work after restart'
    const failed = jobs.cancelFor(id)
    if (failed) failures.push(`${failed} job cancellation${failed === 1 ? '' : 's'} failed`)
    try {
      if (team.screen()?.personaId === id) team.release(id)
      event(id, [failures.length ? access : 'Access revoked', ...failures].join('; '))
      if (!failures.length) ensure(run('DELETE FROM revocations WHERE id=?', id).changes === 1)
    } catch {
      failures.push('could not record revocation')
    }
    ensure(!failures.length, `${access}; ${failures.join('; ')}. Retry revocation.`)
    revoking.delete(id)
    return { ok: true }
  }
  function snapshot() {
    const latest = jobs
      .list()
      .map(job => ({ ...job, branch: preview(job.branch, 160), error: preview(job.error, 400) }))
    return withHistory(
      {
        computerId,
        endpoint,
        projects,
        workers: runner
          .catalog()
          .map(worker => (worker.reason ? { ...worker, reason: preview(worker.reason, 160) } : worker)),
        personas: [...roster(), ...pending()],
        jobs: latest.filter(isOpen),
        events: [],
        messages: [],
        screen: team.screen()
      },
      {
        personas: revoked(),
        jobs: latest.filter(job => !isOpen(job)),
        events: all('SELECT * FROM events ORDER BY rowid DESC LIMIT 80'),
        messages: team.messages()
      }
    )
  }
  const actions = new Map(
    Object.entries({ snapshot, create: input => issue(input), rotate: input => issue(input, true), revoke })
  )
  actions.set('launch', input => ({ ok: true, id: jobs.submit(active(input.personaId), input, true).id }))
  actions.set('detail', jobs.detail)
  actions.set('send', input => team.send('owner', input))
  actions.set('release', () => team.release())
  for (const name of ['approve', 'pause', 'resume', 'stop']) actions.set(name, input => jobs.command(name, input))
  async function call(id, name, input = {}) {
    const agent = active(id)
    run('UPDATE personas SET lastSeen=? WHERE id=?', Date.now(), id)
    switch (name) {
      case 'checkin':
        return team.checkin(id, input)
      case 'inbox':
        return { messages: team.messages(id) }
      case 'claim_task':
        return team.claim(id, input)
      case 'request_screen':
        return team.reserve(id)
      case 'release_screen':
        return team.release(id)
      case 'send_message':
      case 'handoff_task':
        return team.send(id, { ...input, kind: name === 'send_message' ? 'message' : 'handoff' })
      case 'who_is_online':
        return {
          agents: roster().map(({ id, name, status, lastSeen }) => ({ id, name, status, lastSeen })),
          screen: team.screen()
        }
      case 'desk_status':
        return {
          agent: active(id),
          projects: projects.filter(p => agent.projects.includes(p.id)),
          workers: runner.catalog().filter(w => agent.workers.includes(w.id)),
          screen: team.screen()
        }

      case 'job_start':
        return jobs.submit(agent, input)
      case 'job_check':
      case 'job_result':
        return jobs.check(input, id)
      case 'job_stop':
        return jobs.command('stop', input, id)
      case 'list_tasks':
        return jobs.list(id)
      default:
        ensure(false, 'Unknown tool')
    }
  }
  async function admin({ computerId: target, action, input = {} }) {
    ensure(target === computerId && actions.has(action), 'Wrong computer or unknown action')
    return actions.get(action)(input)
  }
  return {
    authenticate,
    admin,
    call,
    close() {
      jobs.close()
      db.close()
    }
  }
}
