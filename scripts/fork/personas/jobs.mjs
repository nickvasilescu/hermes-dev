import { stripVTControlCharacters } from 'node:util'
import { ensure, field, identifier, uid } from './store.mjs'

const columns = 'id,personaId,worker,project,model,title,status,branch,createdAt,updatedAt,error,after'
const open = "('pending','queued','running','paused')"
const finished = ['stopped', 'succeeded', 'failed']
export const isOpen = job => !finished.includes(job.status)
const tail = text =>
  stripVTControlCharacters(text)
    .replace(/hc_[a-f0-9]{64}/g, '[credential]')
    .slice(-32000)

export function jobs(db, config, runner, active, revoking) {
  const { one, all, event, run } = db
  const live = new Map()
  let closed = false
  const limit = config.concurrency ?? 2
  function load(id, personaId) {
    const job = one('SELECT * FROM jobs WHERE id=?', identifier(id))
    ensure(job && (!personaId || job.personaId === personaId), 'Job not found')
    return job
  }
  const summary = id => one(`SELECT ${columns} FROM jobs WHERE id=?`, id)
  function list(actor) {
    if (actor)
      return all(
        `SELECT ${columns} FROM jobs WHERE personaId=? ORDER BY status IN ${open} DESC,rowid DESC LIMIT 60`,
        actor
      )
    return all(`SELECT ${columns} FROM jobs ORDER BY status IN ${open} DESC,rowid DESC LIMIT 100`)
  }
  function transition(job, status, error = null) {
    const result = run('UPDATE jobs SET status=?,updatedAt=?,error=? WHERE id=?', status, Date.now(), error, job.id)
    ensure(result.changes === 1, 'Could not update job status')
    event(job.personaId, `${job.title} · ${status}`, job.id)
  }
  function validate(persona, { worker, model, project }) {
    ensure(persona.projects.includes(project) && config.projects.some(p => p.id === project), 'Project not granted')
    const cli = runner.catalog().find(w => w.id === worker)
    ensure(cli && persona.workers.includes(worker), 'Worker not granted')
    ensure(cli.available, cli.reason || 'Worker unavailable')
    ensure(model === '' || cli.models.includes(model), 'Model unavailable')
  }
  function submit(persona, input, owner = false) {
    const { worker, project, model = '', after = null } = input
    validate(persona, { worker, model, project })
    const prompt = field(input.prompt, 12000),
      title = field(input.title, 100)
    const key = input.requestId ? field(input.requestId, 80) : null
    const old = key && one('SELECT * FROM jobs WHERE personaId=? AND requestId=?', persona.id, key)
    if (old) {
      ensure(
        ['title', 'worker', 'project', 'prompt', 'model', 'after'].every(
          k => old[k] === { title, worker, project, prompt, model, after }[k]
        ),
        'Request ID already used'
      )
      return summary(old.id)
    }
    // Keep retry keys, worktree references and prerequisites until archived by the owner.
    ensure(one('SELECT count(*) n FROM jobs WHERE personaId=?', persona.id).n < 512, 'Agent job storage quota reached')
    if (after !== null) {
      const previous = load(after, persona.id)
      ensure(
        previous.project === project && !['stopped', 'failed'].includes(previous.status),
        'Choose a valid prerequisite in the same project'
      )
    }
    ensure(one(`SELECT count(*) n FROM jobs WHERE status IN ${open}`).n < 48, 'Queue full')
    ensure(
      one(`SELECT count(*) n FROM jobs WHERE status IN ${open} AND personaId=?`, persona.id).n < 8,
      'Agent queue full'
    )
    const id = uid(),
      now = Date.now(),
      status = owner ? 'queued' : 'pending'
    run(
      'INSERT INTO jobs(id,personaId,worker,model,project,title,prompt,after,status,createdAt,updatedAt,requestId) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)',
      id,
      persona.id,
      worker,
      model,
      project,
      title,
      prompt,
      after,
      status,
      now,
      now,
      key
    )
    event(persona.id, `${owner ? 'Owner dispatched' : 'Approval requested'} · ${title}`, id)
    pump()
    return summary(id)
  }
  function report(id, { output, branch, worktree }) {
    if (closed || !live.has(id)) return
    const job = load(id)
    if (!isOpen(job)) return
    run(
      'UPDATE jobs SET output=?,branch=?,worktree=?,updatedAt=? WHERE id=?',
      tail(job.output + (output ?? '')),
      branch ?? job.branch,
      worktree ?? job.worktree,
      Date.now(),
      id
    )
  }
  function complete(job, error) {
    live.delete(job.id)
    if (closed) return
    if (!revoking.has(job.personaId) && isOpen(summary(job.id)))
      transition(job, error ? 'failed' : 'succeeded', error ? tail(String(error)).slice(0, 400) : null)
    pump()
  }
  function launch(job) {
    transition(job, 'running')
    live.set(job.id, null)
    try {
      validate(active(job.personaId), job)
      const handle = runner.start({ ...job, baseJobId: job.after }, patch => report(job.id, patch))
      live.set(job.id, handle)
      handle.done.then(
        result => complete(job, result?.error),
        () => complete(job, 'Worker interrupted')
      )
    } catch {
      live.delete(job.id)
      transition(job, 'failed', 'Unable to start authorized worker')
    }
  }
  function pump() {
    if (closed) return
    for (const job of all("SELECT * FROM jobs WHERE status IN ('queued','pending') ORDER BY rowid")) {
      if (revoking.has(job.personaId)) continue
      if (job.after) {
        const parent = summary(job.after)
        if (!parent || ['stopped', 'failed'].includes(parent.status))
          transition(job, 'stopped', 'Prerequisite did not succeed')
        if (parent?.status !== 'succeeded') continue
      }
      if (job.status === 'queued' && live.size < limit) launch(job)
    }
  }
  function command(action, { id }, personaId) {
    const job = load(id, personaId),
      handle = live.get(id)
    ensure(isOpen(job), 'Job has already ended')
    ensure(action === 'stop' || !revoking.has(job.personaId), 'Agent revocation in progress')
    if (action === 'stop') {
      handle?.stop()
      transition(job, 'stopped')
    } else if (action === 'approve') {
      ensure(job.status === 'pending', 'Not awaiting approval')
      validate(active(job.personaId), job)
      transition(job, 'queued')
    } else {
      ensure(handle && job.status === (action === 'pause' ? 'running' : 'paused'), 'Job state changed')
      handle[action]()
      transition(job, action === 'pause' ? 'paused' : 'running')
    }
    pump()
    return { ok: true }
  }
  function cancelFor(id) {
    let failed = 0
    for (const job of all(
      `SELECT id,personaId,title FROM jobs WHERE personaId=? AND status IN ${open} ORDER BY rowid`,
      id
    )) {
      try {
        live.get(job.id)?.stop()
        transition(job, 'stopped', 'Access revoked')
      } catch {
        // Never mark a failed stop as complete: the owner can retry revocation.
        failed++
      }
    }
    return failed
  }
  async function detail({ id }) {
    const job = load(id)
    let changes = job.worktree ? await runner.inspect(job) : { files: [], diff: '' }
    const current = job.worktree ? load(id) : job
    // The renderer stops polling a terminal run. If the worker finished mid-read,
    // do one final inspection instead of caching an earlier diff as its result.
    if (isOpen(job) && !isOpen(current)) changes = await runner.inspect(current)
    const { prompt, output, worktree } = current
    return { job: summary(id), prompt, output, worktree, ...changes }
  }
  function check({ id }, actor) {
    const job = load(id, actor)
    return { ...summary(id), output: job.output }
  }
  function close() {
    closed = true
    for (const handle of live.values()) handle.stop()
  }
  // Only the scheduler owns handles. Never trust old PIDs or re-run an interrupted request.
  for (const job of all("SELECT * FROM jobs WHERE status IN ('running','paused','queued')"))
    transition(job, 'failed', 'Service restarted; review before resubmitting')
  pump()
  return { list, submit, check, detail, command, cancelFor, close }
}
