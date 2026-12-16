import { ensure, field, identifier, uid } from './store.mjs'

// The screen reservation coordinates cooperating peers only. It never grants relay input.
export function coordination(db, active) {
  const { run, all, one, event } = db
  let lease = null
  const screen = () => (lease?.expiresAt > Date.now() ? lease : null)
  function release(id) {
    ensure(!id || screen()?.personaId === id, 'Not your reservation')
    const previous = lease
    lease = null
    if (previous) event(previous.personaId, 'Screen reservation released')
    return { ok: true }
  }
  function reserve(id) {
    ensure(!screen() || screen().personaId === id, 'Screen already reserved')
    if (!screen()) event(id, 'Screen reserved')
    lease = { personaId: id, expiresAt: Date.now() + 90000 }
    return lease
  }
  function send(from, { to, text, kind = 'message', jobId = null }) {
    ensure(['message', 'handoff', 'question'].includes(kind) && from !== to, 'Invalid recipient or message')
    if (to !== 'owner') active(to)
    if (jobId !== null) {
      const job = one('SELECT personaId,project FROM jobs WHERE id=?', identifier(jobId))
      ensure(job && (from === 'owner' || job.personaId === from), 'Unknown job')
      if (to !== 'owner') ensure(active(to).projects.includes(job.project), 'Project not granted')
    }
    const id = uid()
    run(
      'INSERT INTO messages (id,at,"from","to",text,kind,jobId) VALUES (?,?,?,?,?,?,?)',
      id,
      Date.now(),
      from,
      to,
      field(text, 1200),
      kind,
      jobId
    )
    event(
      from === 'owner' ? to : from,
      kind === 'handoff' ? 'Handed off a task' : kind === 'question' ? 'Asked a question' : 'Sent a message',
      jobId
    )
    return { ok: true, id }
  }
  function checkin(id, { task, question, done }) {
    const update = done ? null : task === undefined ? active(id).task : field(task, 160)
    if (question) send(id, { to: 'owner', kind: 'question', text: question })
    run(
      'UPDATE personas SET task=?,needsHelp=? WHERE id=?',
      update,
      question ? 1 : done ? 0 : Number(active(id).needsHelp),
      id
    )
    if (done) event(id, 'Marked task complete')
    return { ok: true }
  }
  function claim(id, input) {
    const message = one(
      `SELECT * FROM messages WHERE id=? AND "to"=? AND kind='handoff' AND claimedAt IS NULL`,
      identifier(input.id),
      id
    )
    ensure(message, 'No matching unclaimed handoff')
    run('UPDATE messages SET claimedAt=? WHERE id=?', Date.now(), message.id)
    run('UPDATE personas SET task=? WHERE id=?', message.text.slice(0, 160), id)
    event(id, 'Picked up handoff', message.jobId)
    return { ok: true, text: message.text, jobId: message.jobId }
  }
  function messages(id) {
    if (!id) return all('SELECT * FROM messages ORDER BY rowid DESC LIMIT 30')
    return all('SELECT * FROM messages WHERE "to"=? ORDER BY rowid DESC LIMIT 30', id)
  }
  return { screen, release, reserve, send, checkin, claim, messages }
}
