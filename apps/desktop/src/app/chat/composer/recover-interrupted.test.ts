// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'

import type { GatewayRequest } from '@/app/session/hooks/use-prompt-actions/utils'
import { $queuedPromptsBySession } from '@/store/composer-queue'
import { $sessions } from '@/store/session'

import { recoverOnOwner, recoveryHandler } from './recover-interrupted'

const lost = { admission_id: 'lost', status: 'unknown', execution_generation: 4, text: '/unsafe' }
const snapshot = {
  session_id: 's',
  stored_session_id: 's',
  running: false,
  pending: [lost],
  execution_generation: 9,
  authority_epoch: 2,
  revision: 10,
  prompts: [],
  open_requests: [],
  info: {}
}
const follow = { admission_id: 'next', status: 'queued' }
const resolved = { status: 'terminal', outcome: 'interrupted', admission_id: 'lost', execution_generation: 4 }
const after = { ...snapshot, revision: 11, pending: [] }
function fixture(before: object = snapshot, result: object = resolved, refreshed: object = after) {
  const request = vi
    .fn()
    .mockResolvedValueOnce(before)
    .mockResolvedValueOnce(result)
    .mockResolvedValueOnce(refreshed)
    .mockResolvedValueOnce({ admission_id: 'new', status: 'started' })
  const run = (queued = false) =>
    recoverOnOwner(request as GatewayRequest, {
      id: 'lost',
      generation: 4,
      session: 's',
      queued,
      resume: true,
      check: () => {}
    })
  return { run, request }
}
afterEach(() => {
  $sessions.set([])
  localStorage.clear()
  $queuedPromptsBySession.set({})
})
it('issues a single stable check-in for the same session, never the original input', async () => {
  const { run, request } = fixture()
  await run()
  expect(request.mock.calls.map(([method]) => method)).toEqual([
    'session.resume',
    'prompt.resolve_unknown',
    'session.resume',
    'prompt.submit'
  ])
  expect(request.mock.calls[3][1]).toEqual({
    session_id: 's',
    submission_id: 'resume:lost:4',
    text: expect.stringMatching(/do not repeat/i)
  })
})
it('releases real queued work without a second prompt', async () => {
  const { run, request } = fixture({ ...snapshot, pending: [lost, follow] })
  await run(true)
  expect(request.mock.calls[1]).toEqual([
    'prompt.resolve_unknown',
    { session_id: 's', admission_id: 'lost', execution_generation: 4 }
  ])
  expect(request.mock.calls).toHaveLength(2)
})
it.each([
  { running: true },
  { queue_held: true },
  { prompts: [{}] },
  { open_requests: [{}] },
  { pending: [follow] },
  { pending: [lost, follow] },
  { pending: [{ ...lost, execution_generation: 7 }] },
  { pending: [{ ...lost, execution_generation: null }] },
  { session_id: 'other' },
  { info: { resume_supported: false } }
])('refuses unsafe or unsupported resume %j', async change => {
  const { run, request } = fixture({ ...snapshot, ...change })
  await expect(run()).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(1)
})
it.each([
  { revision: 12 },
  { authority_epoch: 3 },
  { execution_generation: 10 },
  { pending: [follow] },
  { running: true }
])('never submits after drift %j', async change => {
  const { run, request } = fixture(snapshot, resolved, { ...after, ...change })
  await expect(run()).rejects.toThrow()
  expect(request).toHaveBeenCalledTimes(3)
})
it('preserves a recovered answer', async () => {
  const { run, request } = fixture(snapshot, { ...resolved, outcome: 'completed' })
  await run()
  expect(request).toHaveBeenCalledTimes(2)
})
it.each(['agy', 'claude-code', 'codex', 'grok-build'])('does not guess how to resume %s', async harness => {
  const info = { harness, native_session_id: 'native-a', cwd: '/workspace' }
  const { run, request } = fixture({ ...snapshot, info })
  await expect(run()).rejects.toThrow(/unavailable/)
  expect(request).toHaveBeenCalledTimes(1)
})
it('keeps supported continuations on the original native session and rejects a workspace change', async () => {
  const info = { harness: 'custom', native_session_id: 'native-a', resume_supported: true, cwd: '/workspace' }
  const { run, request } = fixture({ ...snapshot, info }, resolved, { ...after, info })
  await run()
  expect(request.mock.calls[3][1]).toEqual({
    session_id: 's',
    submission_id: 'resume:lost:4',
    text: expect.any(String)
  })
  for (const drift of [
    { workspace: '/other' },
    { cwd: '/other' },
    { native_session_id: 'native-b' },
    { harness: 'pi' }
  ]) {
    const stale = fixture({ ...snapshot, info }, resolved, { ...after, info: { ...info, ...drift } })
    await expect(stale.run()).rejects.toThrow()
    expect(stale.request).toHaveBeenCalledTimes(3)
  }
})
it('does not retry or switch routes on a missing admission receipt', async () => {
  const { request, run } = fixture()
  request
    .mockReset()
    .mockResolvedValueOnce(snapshot)
    .mockResolvedValueOnce(resolved)
    .mockResolvedValueOnce(after)
    .mockRejectedValueOnce(new Error('offline'))
  await expect(run()).rejects.toThrow('offline')
  expect(request).toHaveBeenCalledTimes(4)
})
it('refuses a stale route or two owners claiming the same session before dialing', async () => {
  const row = { id: 's', profile: 'default', connection_id: 'one' }
  const other = { ...row, connection_id: 'two' }
  $sessions.set([row] as never)
  const entries = [
    { id: 'lost', serverStatus: 'unknown', lostGeneration: 4, text: 'original', queuedAt: 1, attachments: [] }
  ]
  $queuedPromptsBySession.set({ s: entries })
  const click = recoveryHandler('s', 's', entries)
  $sessions.set([row, other] as never)
  await expect(click('lost', true)).rejects.toThrow(/changed|owner/)
  $sessions.set([other] as never)
  await expect(click('lost', true)).rejects.toThrow(/owner/)
})
it('Discard never submits even with an empty FIFO', async () => {
  const { request } = fixture()
  await recoverOnOwner(request as GatewayRequest, {
    session: 's',
    id: 'lost',
    generation: 4,
    queued: false,
    resume: false,
    check: () => {}
  })
  expect(request.mock.calls.map(([method]) => method)).toEqual(['session.resume', 'prompt.resolve_unknown'])
})
it('requires the original native workspace even with advertised resume', async () => {
  const { run, request } = fixture({
    ...snapshot,
    info: { harness: 'agy', native_session_id: 'native-a', resume_supported: true }
  })
  await expect(run()).rejects.toThrow(/unavailable/)
  expect(request).toHaveBeenCalledTimes(1)
})
it('does not indirectly start an unsupported native follower via Discard', async () => {
  const { request } = fixture({
    ...snapshot,
    pending: [lost, follow],
    info: { harness: 'codex', resume_supported: false }
  })
  await expect(
    recoverOnOwner(request as GatewayRequest, {
      session: 's',
      id: 'lost',
      generation: 4,
      queued: true,
      resume: false,
      check: () => {}
    })
  ).rejects.toThrow(/unavailable/)
  expect(request).toHaveBeenCalledTimes(1)
})
