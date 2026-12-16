import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'

import { createClientSessionState } from '@/lib/chat-runtime'
import { $clarifyRequests, setClarifyRequest } from '@/store/clarify'
import { $approvalRequests, clearApprovalRequest, setApprovalRequest } from '@/store/prompts'
import { $sessions } from '@/store/session'
import { clearAllSessionStates, publishSessionState, recordSessionEventScope } from '@/store/session-states'
import { resetSessionTriageForTests } from '@/store/session-triage'
import { makeSessionInfo } from '@/test/session-info'

import { useAgentSidebar } from './use-agent-sidebar'

const row = makeSessionInfo({ id: 'chat', source: 'desktop', message_count: 2, title: 'Work' })
const useSidebar = () => useAgentSidebar({} as Parameters<typeof useAgentSidebar>[0])

afterEach(() => {
  cleanup()
  clearAllSessionStates()
  clearApprovalRequest('runtime')
  $clarifyRequests.set({})
  resetSessionTriageForTests()
  $sessions.set([])
})

it('files the current question across replay, not a replacement or a new approval', () => {
  $sessions.set([row])
  const ask = (requestId: string) => setClarifyRequest({ sessionId: 'runtime', requestId, questions: [] })
  publishSessionState('runtime', { ...createClientSessionState(row.id, []), needsInput: true })
  ask('first')
  const { result } = renderHook(useSidebar)
  expect(result.current.rows).toHaveLength(1)
  act(() => result.current.shared.triage.settle(row))
  act(() => ask('first'))
  expect(result.current.rows).toHaveLength(0)
  expect(result.current.triaged.settled).toHaveLength(1)
  act(() => ask('second'))
  expect(result.current.rows).toHaveLength(1)
  act(() => result.current.shared.triage.settle(row))
  act(() => setApprovalRequest({ sessionId: 'runtime', requestId: 'allow', command: 'test', description: 'Test' }))
  expect(result.current.rows).toHaveLength(1)
  expect($approvalRequests.get().runtime?.requestId).toBe('allow')
})

it('a prompt on another gateway cannot wake the filed twin', () => {
  const remote = { ...row, connection_id: 'orgo' }
  const local = { ...row, connection_id: 'local' }
  $sessions.set([remote, local])
  const { result } = renderHook(useSidebar)
  act(() => result.current.shared.triage.settle(local))
  act(() => result.current.shared.triage.settle(remote))
  act(() => {
    recordSessionEventScope({ connectionId: 'orgo', profile: 'default', session_id: 'runtime' })
    publishSessionState('runtime', { ...createClientSessionState(row.id, []), needsInput: true })
    setClarifyRequest({ sessionId: 'runtime', requestId: 'question', questions: [] })
  })
  expect(result.current.shared.triage.stateOf(remote)).toBeNull()
  expect(result.current.shared.triage.stateOf(local)).toBe('settled')
  act(() => {
    $clarifyRequests.set({})
    clearAllSessionStates()
    recordSessionEventScope({ connectionId: 'orgo', profile: 'default', session_id: 'runtime' })
    publishSessionState(
      'runtime',
      createClientSessionState(row.id, [
        { id: 'failed', role: 'assistant', parts: [], error: 'failed', completedAt: Date.now() / 1000 + 1 }
      ])
    )
  })
  expect(result.current.shared.triage.stateOf(remote)).toBeNull()
  expect(result.current.shared.triage.stateOf(local)).toBe('settled')
})
