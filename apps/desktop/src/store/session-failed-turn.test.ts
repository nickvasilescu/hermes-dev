import { afterEach, describe, expect, it } from 'vitest'

import type { ChatMessage } from '@/lib/chat-messages'
import { createClientSessionState } from '@/lib/chat-runtime'

import { $failedTurnAtBySession } from './session-failed-turn'
import { clearAllSessionStates, publishSessionState } from './session-states'

const user = { id: 'u1', role: 'user', parts: [], timestamp: 100 } as unknown as ChatMessage
const failed = { id: 'a1', role: 'assistant', parts: [], error: 'boom', completedAt: 200 } as unknown as ChatMessage
const answered = { id: 'a1', role: 'assistant', parts: [], completedAt: 200 } as unknown as ChatMessage

describe('$failedTurnAtBySession', () => {
  afterEach(() => clearAllSessionStates())

  it('names the stored chat whose last turn failed, with the failure time in ms', () => {
    publishSessionState('rt-1', createClientSessionState('stored-1', [user, failed]))
    publishSessionState('rt-2', createClientSessionState('stored-2', [user, answered]))

    expect($failedTurnAtBySession.get()).toEqual({ 'stored-1': 200_000 })
  })

  it('clears once a new turn runs in the chat', () => {
    publishSessionState('rt-1', createClientSessionState('stored-1', [user, failed]))
    publishSessionState('rt-1', { ...createClientSessionState('stored-1', [user, failed]), busy: true })

    expect($failedTurnAtBySession.get()).toEqual({})
  })
})
