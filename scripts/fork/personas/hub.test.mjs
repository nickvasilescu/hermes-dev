import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createHub } from './hub.mjs'

const computerId = 'aaaaaaaa-1111-2222-3333-444444444444'
const grants = { projects: ['web'], workers: ['codex', 'claude'] }
function inspectStorage(t, { stateDir }) {
  const db = new DatabaseSync(join(stateDir, 'hub.sqlite'))
  t.after(() => db.close())
  return db
}
function fixture(t) {
  const stateDir = mkdtempSync(join(tmpdir(), 'persona-'))
  t.after(() => rmSync(stateDir, { recursive: true, force: true }))
  const config = {
    stateDir,
    computerId,
    projects: [
      { id: 'web', name: 'Web' },
      { id: 'api', name: 'API' }
    ]
  }
  const catalog = () => ['codex', 'claude', 'check'].map(id => ({ id, name: id, available: true, models: ['fast'] }))
  const running = new Map()
  const runner = {
    catalog,
    start(job, emit) {
      const { promise: done, resolve } = Promise.withResolvers()
      running.set(job.id, { resolve, emit })
      return {
        done,
        stop() {
          resolve({ error: 'Stopped' })
        },
        pause() {},
        resume() {}
      }
    },
    async inspect() {
      return { files: [], diff: '' }
    }
  }
  const hub = createHub(config, runner)
  t.after(() => hub.close())
  const admin = (action, input = {}) => hub.admin({ computerId, action, input })
  const persona = name => admin('create', { name, ...grants })
  return { hub, admin, persona, config, runner, running }
}

test('only active credentials work; snapshots and storage never contain the bearer', async t => {
  const { hub, admin, persona, config } = fixture(t)
  const { persona: agent, token } = await persona('Muse')
  assert.equal(hub.authenticate(token), agent.id)
  assert.equal(hub.authenticate(''), null)
  assert.equal((await admin('snapshot')).personas[0].status, 'new')
  const second = await admin('rotate', { id: agent.id })
  assert.equal(hub.authenticate(token), null)
  assert.equal(hub.authenticate(second.token), agent.id)
  assert.equal(JSON.stringify(await admin('snapshot')).includes(second.token), false)
  assert.equal(readFileSync(join(config.stateDir, 'hub.sqlite')).includes(second.token), false)
  await admin('revoke', { id: agent.id })
  assert.equal(hub.authenticate(second.token), null)
  await assert.rejects(admin('rotate', { id: agent.id }))
  await assert.rejects(hub.admin({ computerId: 'different', action: 'snapshot' }))
})
test('revocation also stops a long-lived job pushed outside recent history', async t => {
  const { hub, admin, persona } = fixture(t)
  const {
    persona: { id }
  } = await persona('Reviewer')
  const job = await admin('launch', { ...spec, personaId: id })
  for (let n = 0; n < 61; n++) {
    const waiting = await hub.call(id, 'job_start', spec)
    await hub.call(id, 'job_stop', { id: waiting.id })
  }
  await admin('revoke', { id })
  assert.equal((await admin('detail', { id: job.id })).job.status, 'stopped')
})
test('revocation tries every open job after a stop throws and can retry the failed stop', async t => {
  const { hub, admin, persona, runner } = fixture(t)
  const {
    persona: { id },
    token
  } = await persona('Reviewer')
  const start = runner.start
  const attempts = []
  runner.start = (job, emit) => {
    const handle = start(job, emit)
    return {
      ...handle,
      stop() {
        attempts.push([job.id, hub.authenticate(token) === null])
        if (attempts.length === 1) throw new Error('runner internals')
        handle.stop()
      }
    }
  }
  const launch = () => admin('launch', { ...spec, personaId: id })
  const first = await launch()
  await admin('pause', first)
  const second = await launch()
  await launch()
  await hub.call(id, 'job_start', spec)
  await hub.call(id, 'request_screen')
  await assert.rejects(admin('revoke', { id }), /1 job.*retry/i)
  assert.equal(hub.authenticate(token), null)
  assert.deepEqual(attempts, [
    [first.id, true],
    [second.id, true]
  ])
  const view = await admin('snapshot')
  assert.equal(view.screen, null)
  assert.equal(view.personas[0].revocationPending, true)
  assert.equal(view.jobs.filter(job => job.status === 'stopped').length, 3)
  assert.equal(view.jobs[0].status, 'paused')
  await admin('revoke', { id })
  assert.deepEqual(attempts.at(-1), [first.id, true])
  assert.ok((await admin('snapshot')).jobs.every(job => job.status === 'stopped'))
})
test('revocation continues after a failed job update and retries without restarting queued work', async t => {
  const { hub, admin, persona, config, running } = fixture(t)
  const {
    persona: { id },
    token
  } = await persona('Reviewer')
  const launch = title => admin('launch', { ...spec, title, personaId: id })
  await launch('Blocked')
  await launch('Other')
  await launch('Blocked')
  await hub.call(id, 'job_start', spec)
  const db = inspectStorage(t, config)
  db.exec(`CREATE TRIGGER block_stop BEFORE UPDATE OF status ON jobs
    WHEN OLD.title='Blocked' AND NEW.status='stopped' BEGIN
      SELECT CASE WHEN OLD.status='queued' THEN RAISE(IGNORE) ELSE RAISE(ABORT,'write failed') END;
    END`)
  await assert.rejects(admin('revoke', { id }), /2 job.*retry/i)
  await tick()
  assert.equal(hub.authenticate(token), null)
  assert.equal(running.size, 2)
  const view = await admin('snapshot')
  assert.deepEqual(
    view.jobs.map(job => job.status),
    ['queued', 'running', 'stopped', 'stopped']
  )
  db.exec('DROP TRIGGER block_stop')
  await admin('revoke', { id })
  assert.ok((await admin('snapshot')).jobs.every(job => job.status === 'stopped'))
})
test('failed credential update still blocks access across restart and cancels all work', async t => {
  const { hub, admin, persona, config, runner } = fixture(t)
  const {
    persona: { id },
    token
  } = await persona('Reviewer')
  await admin('launch', { ...spec, personaId: id })
  await hub.call(id, 'job_start', spec)
  const db = inspectStorage(t, config)
  db.exec(`CREATE TRIGGER block_revoke BEFORE UPDATE OF hash ON personas
    BEGIN SELECT RAISE(ABORT,'write failed'); END`)
  await assert.rejects(admin('revoke', { id }), /credential.*retry/i)
  assert.equal(hub.authenticate(token), null)
  await assert.rejects(hub.call(id, 'desk_status'))
  const view = await admin('snapshot')
  assert.equal(view.personas[0].status, 'revoked')
  assert.ok(view.jobs.every(job => job.status === 'stopped'))
  hub.close()
  db.exec('DROP TRIGGER block_revoke')
  const next = createHub(config, runner)
  t.after(() => next.close())
  assert.equal(next.authenticate(token), null)
  await next.admin({ computerId, action: 'revoke', input: { id } })
  assert.equal(next.authenticate(token), null)
})
test('a failed revocation insert still clears the bearer across restart and cancels work', async t => {
  const { hub, admin, persona, config, runner } = fixture(t)
  const {
    persona: { id },
    token
  } = await persona('Reviewer')
  await admin('launch', { ...spec, personaId: id })
  await hub.call(id, 'job_start', spec)
  await hub.call(id, 'request_screen')
  const db = inspectStorage(t, config)
  db.exec(`CREATE TRIGGER block_intent BEFORE INSERT ON revocations
    BEGIN SELECT RAISE(ABORT,'write failed'); END`)
  await assert.rejects(admin('revoke', { id }), /retry/i)
  assert.equal(hub.authenticate(token), null)
  await assert.rejects(hub.call(id, 'desk_status'))
  const view = await admin('snapshot')
  assert.equal(view.screen, null)
  assert.deepEqual(
    view.jobs.map(job => job.status),
    ['stopped', 'stopped']
  )
  assert.equal(view.personas[0].revocationPending, true)
  assert.equal(view.personas[0].status, 'revoked')
  hub.close()
  const next = createHub(config, runner)
  t.after(() => next.close())
  assert.equal(next.authenticate(token), null)
  await assert.rejects(next.call(id, 'desk_status'))
  assert.equal((await next.admin({ computerId, action: 'snapshot' })).personas[0].status, 'revoked')
  db.exec('DROP TRIGGER block_intent')
  await next.admin({ computerId, action: 'revoke', input: { id } })
  assert.equal((await next.admin({ computerId, action: 'snapshot' })).personas[0].revocationPending, false)
})
test('two failed revocation writes warn of a temporary block and keep retry visible', async t => {
  const { hub, admin, persona, config } = fixture(t)
  const {
    persona: { id },
    token
  } = await persona('Reviewer')
  await hub.call(id, 'job_start', spec)
  const db = inspectStorage(t, config)
  db.exec(`CREATE TRIGGER block_intent BEFORE INSERT ON revocations
    BEGIN SELECT RAISE(ABORT,'write failed'); END;
    CREATE TRIGGER block_hash BEFORE UPDATE OF hash ON personas
    BEGIN SELECT RAISE(ABORT,'write failed'); END`)
  await assert.rejects(admin('revoke', { id }), /in memory only.*retry/i)
  assert.equal(hub.authenticate(token), null)
  const view = await admin('snapshot')
  assert.equal(view.personas[0].revocationPending, true)
  assert.equal(view.personas[0].status, 'revoked')
  assert.equal(view.jobs[0].status, 'stopped')
  assert.match(view.events[0].text, /in memory only/i)
  db.exec('DROP TRIGGER block_intent; DROP TRIGGER block_hash')
  await admin('revoke', { id })
  assert.equal(hub.authenticate(token), null)
  assert.equal((await admin('snapshot')).personas[0].revocationPending, false)
})
test('failed credential updates stay available for retry outside the revoked history window', async t => {
  const { hub, admin, persona, config, runner } = fixture(t)
  const db = inspectStorage(t, config)
  db.exec(`CREATE TRIGGER block_hash BEFORE UPDATE OF hash ON personas
    BEGIN SELECT RAISE(ABORT,'write failed'); END`)
  const ids = []
  for (let i = 0; i < 17; i++) {
    const { id } = (await persona(`Agent${i}`)).persona
    ids.push(id)
    await assert.rejects(admin('revoke', { id }), /credential.*retry/i)
  }
  hub.close()
  const next = createHub(config, runner)
  t.after(() => next.close())
  const view = await next.admin({ computerId, action: 'snapshot' })
  assert.deepEqual(
    view.personas
      .filter(p => p.revocationPending)
      .map(p => p.id)
      .sort(),
    ids.sort()
  )
})
test('a malformed ID cannot report a successful revoke while keeping the real bearer alive', async t => {
  const { hub, admin, persona } = fixture(t)
  const {
    persona: { id },
    token
  } = await persona('Agent')
  await assert.rejects(admin('revoke', { id: ` ${id}` }))
  assert.equal(hub.authenticate(token), id)
})

test('job storage quota survives stopping pending work without breaking retries or another agent', async t => {
  const { hub, config, persona } = fixture(t)
  const a = (await persona('Requester')).persona.id
  const b = (await persona('Peer')).persona.id
  const db = inspectStorage(t, config)
  // Seed terminal history in a single transaction; exercise the boundary through the agent API.
  db.prepare(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<511)
    INSERT INTO jobs(id,personaId,status) SELECT printf('%024x',n),?,'stopped' FROM rows`).run(a)
  const input = { ...spec, requestId: 'last' }
  const { id } = await hub.call(a, 'job_start', input)
  await hub.call(a, 'job_stop', { id })
  await assert.rejects(hub.call(a, 'job_start', spec), /storage quota/i)
  assert.equal((await hub.call(a, 'job_start', input)).id, id)
  assert.equal((await hub.call(b, 'job_start', spec)).status, 'pending')
})
test('only approved work runs; failed prerequisite stops children and double-approval is rejected', async t => {
  const { hub, admin, persona, running } = fixture(t)
  const {
    persona: { id }
  } = await persona('Agent')
  const parent = await hub.call(id, 'job_start', spec)
  const child = await hub.call(id, 'job_start', { ...spec, after: parent.id })
  await admin('approve', { id: child.id })
  await assert.rejects(admin('approve', { id: child.id }))
  assert.equal(running.size, 0)
  await admin('approve', { id: parent.id })
  running.get(parent.id).resolve({ error: 'failed' })
  await tick()
  assert.equal((await admin('detail', { id: child.id })).job.status, 'stopped')
  assert.equal(running.size, 1)
})

const spec = { worker: 'codex', project: 'web', title: 'Build', prompt: 'Please test', model: 'fast' }
const tick = () => new Promise(resolve => setImmediate(resolve))
test('the credential fixes requester, scope, and privacy; dispatch is approval gated and idempotent', async t => {
  const { hub, admin, persona, running } = fixture(t)
  const a = (await persona('Duet')).persona.id,
    b = (await persona('Muse')).persona.id
  const start = input => hub.call(a, 'job_start', { ...spec, ...input })
  await assert.rejects(start({ project: 'api' }))
  await assert.rejects(start({ worker: 'check' }))
  await assert.rejects(start({ model: 'other' }))
  const { id } = await start({ requestId: 'unique-1', personaId: b })
  assert.equal((await start({ requestId: 'unique-1' })).id, id)
  assert.equal((await admin('detail', { id })).job.personaId, a)
  assert.equal((await admin('detail', { id })).job.status, 'pending')
  assert.equal(running.size, 0)
  await assert.rejects(hub.call(b, 'job_check', { id }))
  await assert.rejects(hub.call(a, 'approve', { id }))
  await admin('approve', { id })
  running.get(id).emit({ output: 'Tests passed', worktree: '/private', branch: 'feat/job' })
  assert.equal((await admin('detail', { id })).output, 'Tests passed')
  await admin('pause', { id })
  assert.equal((await admin('snapshot')).jobs[0].status, 'paused')
  await admin('resume', { id })
  const next = await admin('launch', { ...spec, personaId: a, after: id, worker: 'claude' })
  assert.equal(running.size, 1)
  running.get(id).resolve({})
  await tick()
  assert.ok(running.has(next.id))
  assert.equal((await hub.call(a, 'job_result', { id })).output, 'Tests passed')
  await admin('revoke', { id: a })
  await tick()
  assert.equal((await admin('detail', { id: next.id })).job.status, 'stopped')
  await assert.rejects(hub.call(a, 'job_start', spec))
})
test('detail pairs a completed job with output emitted during inspection', async t => {
  const { admin, persona, runner, running } = fixture(t)
  const { id } = await admin('launch', { ...spec, personaId: (await persona('Build')).persona.id })
  const handle = running.get(id)
  handle.emit({ worktree: '/private', output: 'begin' })
  const inspection = Promise.withResolvers()
  let attempts = 0
  runner.inspect = async () => (++attempts === 1 ? inspection.promise : { files: ['latest'], diff: 'final diff' })
  const pending = admin('detail', { id })
  handle.emit({ output: ' end' })
  handle.resolve({})
  await tick()
  inspection.resolve({ files: ['example'], diff: 'diff' })
  const detail = await pending
  assert.equal(detail.job.status, 'succeeded')
  assert.equal(detail.output, 'begin end')
  assert.equal(detail.diff, 'final diff')
  assert.deepEqual(detail.files, ['latest'])
})
test('message history rolls per sender across handoffs, questions and ordinary messages', async t => {
  const { hub, config, persona, admin } = fixture(t)
  const a = (await persona('Requester')).persona.id
  const b = (await persona('Peer')).persona.id
  await admin('send', { to: a, text: 'Owner reply' })
  const { id } = await hub.call(a, 'handoff_task', { to: b, text: 'Oldest' })
  const db = inspectStorage(t, config)
  db.prepare(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<254)
    INSERT INTO messages(id,"from","to",kind,text) SELECT printf('%024x',n),?,'owner','message','note' FROM rows`).run(
    a
  )
  await hub.call(a, 'send_message', { to: b, text: 'Recent' })
  await hub.call(a, 'checkin', { question: 'Check?' })
  assert.equal(db.prepare('SELECT count(*) n FROM messages WHERE "from"=?').get(a).n, 256)
  await assert.rejects(hub.call(b, 'claim_task', { id }))
  assert.equal((await hub.call(b, 'inbox')).messages[0].text, 'Recent')
  assert.equal((await hub.call(a, 'inbox')).messages[0].text, 'Owner reply')
})
test('shared presence, private messages, single-use handoff, and expiring screen reservations', async t => {
  const { hub, admin, persona } = fixture(t)
  const a = (await persona('Dot')).persona.id,
    b = (await persona('Hermes')).persona.id
  await hub.call(a, 'checkin', { task: 'Planning', question: 'Proceed?' })
  const view = await admin('snapshot')
  assert.equal(view.personas[0].needsHelp, true)
  assert.equal(view.personas[0].status, 'active')
  assert.equal(view.messages[0].to, 'owner')
  assert.deepEqual((await hub.call(b, 'inbox')).messages, [])
  await admin('send', { to: a, text: 'Yes', kind: 'message' })
  assert.equal((await hub.call(a, 'inbox')).messages[0].text, 'Yes')
  assert.equal((await hub.call(b, 'who_is_online')).agents.find(x => x.id === a).name, 'Dot')
  const { id } = await hub.call(a, 'handoff_task', { to: b, text: 'Review PR' })
  await assert.rejects(hub.call(a, 'claim_task', { id }))
  await hub.call(b, 'claim_task', { id })
  await assert.rejects(hub.call(b, 'claim_task', { id }))
  await hub.call(a, 'request_screen')
  await assert.rejects(hub.call(b, 'request_screen'))
  await assert.rejects(hub.call(b, 'release_screen'))
  await admin('release')
  await hub.call(b, 'request_screen')
  await admin('revoke', { id: b })
  assert.equal((await admin('snapshot')).screen, null)
})
test('MCP and REST share identity, consent and revocation; private actions never route over HTTP', async t => {
  const { hub, admin, persona } = fixture(t)
  const { apiServer, ownerServer } = await import('./transport.mjs')
  const api = apiServer(hub)
  const owner = ownerServer(hub)
  await Promise.all([api, owner].map(s => new Promise(r => s.listen(0, '127.0.0.1', r))))
  t.after(() => {
    api.close()
    owner.close()
  })
  const post = (server, path, data, token, headers = {}) =>
    fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: ['Bearer', token].join(' ') } : {}),
        ...headers
      },
      body: JSON.stringify(data)
    })
  const raw = await post(owner, '/', { computerId, action: 'create', input: { name: 'Partner', ...grants } })
  const {
    data: { token, persona: actor }
  } = await raw.json()
  assert.equal((await post(api, '/mcp', {}, null)).status, 401)
  assert.equal((await post(api, '/mcp', {}, token, { origin: 'https://foreign.example' })).status, 403)
  assert.equal((await post(api, '/', { computerId, action: 'snapshot' }, token)).status, 404)
  assert.equal((await post(api, '/v1/approve', { id: 'test' }, token)).status, 404)
  const rpc = (method, params = {}) =>
    post(api, '/mcp', { jsonrpc: '2.0', id: 1, method, params }, token).then(r => r.json())
  const init = await rpc('initialize', { protocolVersion: '2025-06-18' })
  assert.ok(init.result.capabilities.tools)
  const ping = version =>
    post(api, '/mcp', { jsonrpc: '2.0', id: 2, method: 'ping' }, token, { 'MCP-Protocol-Version': version })
  assert.equal((await ping('2025-06-18')).status, 200)
  assert.equal((await ping('2099-01-01')).status, 400)
  assert.equal((await ping('')).status, 400)
  assert.ok((await rpc('tools/list')).result.tools.some(t => t.name === 'job_start'))
  const res = await rpc('tools/call', { name: 'job_start', arguments: spec })
  const { id } = JSON.parse(res.result.content[0].text)
  assert.equal((await admin('detail', { id })).job.personaId, actor.id)
  assert.equal((await post(api, '/v1/job_check', { id }, token)).status, 200)
  assert.equal((await post(api, '/v1/checkin', { task: 'x'.repeat(40000) }, token)).status, 413)
  await admin('rotate', { id: actor.id })
  assert.equal((await post(api, '/v1/job_check', { id }, token)).status, 401)
})
test('reopening does not replay interrupted jobs or lose pending approvals', async t => {
  const { config, runner, persona, hub, admin, running } = fixture(t)
  const {
    persona: { id },
    token
  } = await persona('Creator')
  const first = await admin('launch', { personaId: id, ...spec })
  const wait = await hub.call(id, 'job_start', spec)
  hub.close()
  const next = createHub(config, runner)
  t.after(() => next.close())
  assert.equal(next.authenticate(token), id)
  assert.equal((await next.call(id, 'job_check', { id: first.id })).status, 'failed')
  assert.equal((await next.call(id, 'job_check', { id: wait.id })).status, 'pending')
  assert.equal(running.size, 1)
})

test('byte-bounded snapshot preserves every active agent and open job before recent history', async t => {
  const { hub, runner, running, config, admin } = fixture(t)
  const catalog = runner.catalog()
  for (let i = 0; i < 46; i++)
    catalog.push({
      id: `w${i}`.padEnd(40, 'x'),
      name: `Worker${i}`,
      available: false,
      models: [],
      reason: '界'.repeat(1000)
    })
  runner.catalog = () => catalog
  const workers = catalog.map(w => w.id)
  const ids = []
  for (let i = 0; i < 32; i++) {
    const { persona } = await admin('create', { name: `Agent${i}`, projects: ['web'], workers })
    ids.push(persona.id)
    await hub.call(persona.id, 'checkin', { task: '界'.repeat(160) })
  }
  const live = []
  for (let i = 0; i < 48; i++) {
    const personaId = ids[i % ids.length]
    const input = { ...spec, title: '界'.repeat(100) }
    const job = i < 3 ? await admin('launch', { ...input, personaId }) : await hub.call(personaId, 'job_start', input)
    live.push(job.id)
  }
  const branch = 'feat/' + '🌊'.repeat(5000)
  running.get(live[0]).emit({ branch })
  await admin('pause', { id: live[0] })
  const db = inspectStorage(t, config)
  db.prepare(`WITH RECURSIVE rows(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM rows WHERE n<60)
    INSERT INTO jobs(id,personaId,status,title,error) SELECT printf('%024x',n),?,'failed',?,? FROM rows`).run(
    ids[0],
    '界'.repeat(100),
    '\u0001'.repeat(400)
  )
  const text = '界'.repeat(1200)
  for (let i = 0; i < 30; i++) await hub.call(ids[0], 'send_message', { to: ids[1], text })
  const view = await admin('snapshot')
  const size = Buffer.byteLength(JSON.stringify({ ok: true, data: view }))
  t.diagnostic(`Snapshot including the owner envelope: ${size} bytes`)
  assert.ok(size <= 200000, `${size} bytes`)
  assert.deepEqual(
    view.personas.map(p => p.id),
    ids
  )
  assert.ok(view.personas.every(p => p.workers.length === workers.length))
  assert.deepEqual(
    view.jobs.slice(0, live.length).map(job => job.id),
    live.toReversed()
  )
  assert.ok(view.jobs.length > live.length && view.jobs.length < 100)
  assert.ok(view.events.length && view.messages.length)
  assert.match(view.workers.at(-1).reason, /…$/)
  assert.match(view.jobs[live.length - 1].branch, /…$/)
  assert.match(view.messages[0].text, /…$/)
  assert.equal((await hub.call(ids[1], 'inbox')).messages[0].text, text)
  assert.equal((await admin('detail', { id: live[0] })).job.branch, branch)
})
test('oversized legacy grants are explicitly omitted only in snapshots, keeping all live jobs', async t => {
  const { hub, persona, config, runner } = fixture(t)
  const ids = []
  for (let i = 0; i < 32; i++) ids.push((await persona(`Agent${i}`)).persona.id)
  hub.close()

  // Simulate a database created before the aggregate grant budget was enforced.
  const catalog = prefix => Array.from({ length: 64 }, (_, i) => `${prefix}${i}`.padEnd(40, 'x'))
  const projects = catalog('p')
  const workers = catalog('w')
  const db = inspectStorage(t, config)
  db.prepare('UPDATE personas SET projects=?,workers=?').run(JSON.stringify(projects), JSON.stringify(workers))
  config.projects = projects.map(id => ({ id, name: id }))
  runner.catalog = () => workers.map(id => ({ id, name: id, available: true, models: ['fast'] }))
  const next = createHub(config, runner)
  t.after(() => next.close())
  for (const id of ids) await next.call(id, 'checkin', { task: '界'.repeat(160) })
  const jobs = []
  for (let i = 0; i < 48; i++) {
    const job = await next.call(ids[i % ids.length], 'job_start', {
      ...spec,
      project: projects[i],
      worker: workers[i],
      title: '界'.repeat(100)
    })
    jobs.push(job.id)
  }

  const view = await next.admin({ computerId, action: 'snapshot' })
  const size = Buffer.byteLength(JSON.stringify({ ok: true, data: view }))
  assert.ok(size <= 200000, `${size} bytes`)
  assert.deepEqual(
    view.jobs.map(job => job.id),
    jobs.toReversed()
  )
  assert.deepEqual(
    view.personas.map(p => p.id),
    ids
  )
  const omitted = view.personas.filter(p => p.grantsOmitted === true)
  assert.ok(omitted.length > 0 && omitted.length < ids.length)
  t.diagnostic(`Legacy snapshot including the owner envelope: ${size} bytes; ${omitted.length} grant sets omitted`)
  for (const p of view.personas) {
    assert.deepEqual(p.projects, p.grantsOmitted ? [] : projects)
    assert.deepEqual(p.workers, p.grantsOmitted ? [] : workers)
  }
  const { agent } = await next.call(omitted[0].id, 'desk_status')
  assert.equal(agent.grantsOmitted, undefined)
  assert.deepEqual(agent.projects, projects)
  assert.deepEqual(agent.workers, workers)
})
test('snapshot keeps active identities and only a recent window of revoked identities', async t => {
  const { admin, persona } = fixture(t)
  const current = await persona('Current')
  for (let i = 0; i < 20; i++) {
    const old = await persona(`Retired${i}`)
    await admin('revoke', { id: old.persona.id })
  }
  const { personas } = await admin('snapshot')
  assert.equal(personas.filter(p => p.status === 'revoked').length, 16)
  assert.ok(personas.some(p => p.id === current.persona.id))
  assert.ok(personas.some(p => p.name === 'Retired19'))
  assert.ok(!personas.some(p => p.name === 'Retired0'))
})
test('aggregate grant budget accounts for repeated IDs across agents and frees revoked capacity', async t => {
  const { admin, runner } = fixture(t)
  const workers = Array.from({ length: 64 }, (_, i) => `w${i}`.padEnd(40, 'x'))
  runner.catalog = () => workers.map(id => ({ id, name: id, available: true, models: [] }))
  const create = name => admin('create', { name, workers, projects: [] })
  const first = await create('First')
  for (let i = 1; i < 23; i++) await create(`Agent${i}`)
  await assert.rejects(create('Next'), /grant.*limit/i)
  await admin('revoke', { id: first.persona.id })
  assert.deepEqual((await create('Next')).persona.workers, workers)
})
test('settings limit aggregate serialized bytes including allowed model lists and multibyte labels', async () => {
  const { settings } = await import('./settings.mjs')
  const input = { computerId, projects: [], workers: [], bwrap: '/usr/bin/bwrap' }
  const workers = Array.from({ length: 5 }, (_, i) => ({
    id: `w${i}`,
    name: 'Codex',
    bin: '/bin/codex',
    kind: 'codex',
    models: Array.from({ length: 64 }, (_, j) => `m${j}`.padEnd(120, 'x'))
  }))
  assert.throws(() => settings({ ...input, workers }), /settings.*large/i)
  const projects = Array.from({ length: 64 }, (_, i) => ({ id: `p${i}`, name: '界'.repeat(80), path: '/srv/web' }))
  const mixed = { ...input, projects, workers: workers.slice(0, 2) }
  assert.ok(JSON.stringify(mixed).length < 32768)
  assert.throws(() => settings(mixed), /settings.*large/i)
  assert.equal(settings({ ...input, workers: workers.slice(0, 2) }).workers.length, 2)
})
test('private settings require explicit opt-in before any public bind, reject bad models', async t => {
  const { settings } = await import('./settings.mjs')
  const input = { computerId, projects: [], workers: [], bwrap: '/usr/bin/bwrap' }
  assert.equal(settings(input).host, '127.0.0.1')
  assert.throws(() => settings({ ...input, endpoint: 'https://not-the-domain.example/mcp' }, true))
  assert.throws(() => settings({ ...input, endpoint: 'https://test-lab-1234.orgo.dev/mcp' }))
  assert.equal(settings({ ...input, endpoint: 'https://test-lab-1234.orgo.dev/mcp' }, true).host, '0.0.0.0')
  assert.equal(settings({ ...input, endpoint: 'https://desk-ab12.web.orgo.dev/mcp' }, true).host, '0.0.0.0')
  for (const host of [
    'desk.other.orgo.dev',
    'a.b.web.orgo.dev',
    'desk.web.orgo.dev.example.org',
    'desk.web.orgo.dev:443'
  ]) {
    assert.throws(() => settings({ ...input, endpoint: `https://${host}/mcp` }, true))
  }
  assert.throws(() =>
    settings({
      ...input,
      workers: [{ kind: 'codex', bin: '/bin/codex', name: 'Codex', id: 'codex', models: ['--help'] }]
    })
  )
})
