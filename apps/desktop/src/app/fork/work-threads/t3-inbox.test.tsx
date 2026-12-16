// @vitest-environment jsdom
import type { CanonicalRpcMethods } from '@hermes/shared'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { queryClient } from '@/lib/query-client'
import { $lastRoster } from '@/plugins/hermes-bots/data'
import type * as Gateway from '@/store/gateway'

import { $t3Owner, T3Inbox, T3Section } from './t3-inbox'

const request = vi.hoisted(() => vi.fn())
vi.mock('@/store/gateway', async original => ({
  ...(await original<typeof Gateway>()),
  requestGatewayForAgent: request
}))
afterEach(() => {
  cleanup()
  queryClient.clear()
  $t3Owner.set(null)
  $lastRoster.set([])
  request.mockReset()
})

const owner = { connectionId: 'ssh', id: 'bot', profile: 'work' }
const scope = { environment: 'env1', protocol: 2 }
const row: NonNullable<CanonicalRpcMethods['session.t3']['result']['thread']> = {
  thread_id: 'first',
  run_id: 'run:1',
  title: 'Build',
  model: 'fixture',
  provider: 'codex',
  effort: 'high',
  state: 'blocked',
  run_status: 'waiting',
  has_pending_approval: true,
  has_pending_input: false,
  continuable: false,
  steerable: false,
  parent: '',
  project: 'demo',
  workspace: '/project/worktree',
  created: '2026-01-01T10:00:00Z',
  updated: '2026-01-01T10:01:00Z',
  snoozed: '',
  settled: false,
  queued: 0,
  resumable: false,
  requests: [{ id: 'permit', kind: 'approval', prompt: 'Write a file', questions: [] }],
  items: [{ id: 'tool', run_id: 'run:1', kind: 'command_execution', text: 'Inspecting', status: 'completed' }]
}

it('opens the exact remote owner, answers one live request and drops its view on a route change', async () => {
  request.mockImplementation(async (_id, _profile, _method, params) => {
    if (params.action === 'list') {
      return { ...scope, threads: [row] }
    }
    return { ...scope, thread: row }
  })
  const { rerender } = render(<T3Inbox {...owner} />)
  fireEvent.click(await screen.findByText('Build'))
  expect(await screen.findByText('Inspecting')).toBeTruthy()
  fireEvent.click(await screen.findByText('Deny'))
  await waitFor(() =>
    expect(request).toHaveBeenCalledWith(
      'ssh',
      'work',
      'session.t3',
      expect.objectContaining({
        action: 'deny',
        environment: 'env1',
        thread_id: 'first',
        run_id: 'run:1',
        request_id: 'permit',
        session_id: 'bot',
        profile: 'work',
        command_id: expect.any(String)
      }),
      expect.any(Number),
      expect.anything()
    )
  )
  rerender(<T3Inbox {...owner} profile="other" />)
  expect(screen.queryByText('Inspecting')).toBeNull()
})

it('requires one live canonical roster route, not the display alias or a matching id on a different host', async () => {
  const bot = {
    name: 'alias',
    targetProfile: 'work',
    connectionId: 'ssh',
    canonical_session: { id: 'root', resolved_id: 'bot' }
  }
  $t3Owner.set({ connectionId: 'ssh', id: 'bot' })
  $lastRoster.set([
    { ...bot, connectionId: 'elsewhere' },
    { ...bot, ghost: true }
  ])
  request.mockResolvedValue({ ...scope, threads: [row] })
  render(<T3Section empty="Empty" />)
  expect(request).not.toHaveBeenCalled()
  act(() => $lastRoster.set([bot]))
  expect(await screen.findByText('Build')).toBeTruthy()
  expect(request.mock.calls[0].slice(0, 4)).toEqual([
    'ssh',
    'work',
    'session.t3',
    { action: 'list', profile: 'work', session_id: 'bot' }
  ])
  act(() => $lastRoster.set([bot, { ...bot, targetProfile: 'twin' }]))
  expect(screen.queryByText('Build')).toBeNull()
})

it('keeps incompatible or replaced environments out of an open task', async () => {
  request.mockImplementation(async (_id, _profile, _method, params) =>
    params.action === 'list' ? { ...scope, threads: [row] } : { ...scope, environment: 'other', thread: row }
  )
  render(<T3Inbox {...owner} />)
  fireEvent.click(await screen.findByText('Build'))
  expect(await screen.findByRole('alert')).toBeTruthy()
  expect(screen.queryByText('Deny')).toBeNull()
})

it('renders pinned checkpoint sections for review and never offers a message without a native continuation', async () => {
  const thread = { ...row, requests: [], state: 'completed', run_status: 'completed', has_pending_approval: false }
  const patch = 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-before\n+after'
  request.mockResolvedValue({
    ...scope,
    threads: [thread],
    thread,
    diff: '',
    repositories: [{ repositoryPath: '/worker/lib', relativePath: 'lib', name: 'Library', diff: patch }]
  })
  render(<T3Inbox {...owner} />)
  fireEvent.click(await screen.findByText('Build'))
  fireEvent.click(await screen.findByText('Review changes'))
  expect(await screen.findByText('Library')).toBeTruthy()
  expect(screen.getByText('+1')).toBeTruthy()
  expect(screen.getByText('-1')).toBeTruthy()
  expect(screen.queryByText('Queue')).toBeNull()
})

it.each([true, false])('defaults only to a verified native Neon xhigh choice (available: %s)', async available => {
  const neon = { provider: 'antigravity', driver: 'antigravity', model: 'gemini-4-neon', effort: 'xhigh' }
  const choices = [{ ...neon, driver: 'pi' }, { ...neon, effort: 'high' }]
  if (available) {
    choices.push(neon)
  }
  request.mockResolvedValue({ ...scope, threads: [], projects: [{ id: 'demo', title: 'Test' }], choices })
  render(<T3Inbox {...owner} />)
  fireEvent.click(await screen.findByText(/New task/))
  const model = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Choose a model and effort' })
  expect(model.value).toBe(available ? JSON.stringify(neon) : '')
  expect(request.mock.calls.map(call => call[3].action)).toEqual(['list', 'catalog'])
})

it('does not claim an empty inbox while T3 cannot reconcile its list', async () => {
  request.mockResolvedValue({ ...scope, threads: [], incomplete: true })
  render(<T3Inbox {...owner} empty="All clear." />)
  expect(await screen.findByText(/T3 unavailable/)).toBeTruthy()
  expect(screen.queryByText('All clear.')).toBeNull()
})

it('offers queue but not steer when the active provider lacks native steering', async () => {
  const thread = {
    ...row,
    requests: [],
    state: 'running',
    run_status: 'running',
    has_pending_approval: false,
    continuable: true,
    steerable: false
  }
  request.mockResolvedValue({ ...scope, threads: [thread], thread })
  render(<T3Inbox {...owner} />)
  fireEvent.click(await screen.findByText('Build'))
  expect(await screen.findByText('Queue')).toBeTruthy()
  expect(screen.queryByText('Steer')).toBeNull()
})

it('releases a held T3 queue explicitly without resending the interrupted task', async () => {
  const thread = {
    ...row,
    requests: [],
    state: 'held',
    run_status: 'queued',
    has_pending_approval: false,
    queued: 1,
    resumable: true
  }
  request.mockResolvedValue({ ...scope, threads: [thread], thread })
  render(<T3Inbox {...owner} />)
  fireEvent.click(await screen.findByText('Build'))
  fireEvent.click(await screen.findByText('Resume · Queue (1)'))
  const params = request.mock.calls.at(-1)?.[3]
  expect(params).toMatchObject({ action: 'resume', thread_id: row.thread_id, run_id: row.run_id })
  expect(params).not.toHaveProperty('task')
})
