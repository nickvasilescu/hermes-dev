import { afterEach, describe, expect, it } from 'vitest'

import type { ChatMessage } from '@/lib/chat-messages'

import {
  dropQueuedPromptBubble,
  parkQueuedPromptBubble,
  resetQueuedPromptBubbles,
  takeStartedQueuedPromptBubbles,
  withStartedQueuedPrompts
} from './queued-prompt-bubbles'

const user = (id: string, text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id,
  role: 'user',
  parts: [{ type: 'text', text }],
  ...extra
})

const assistant = (id: string, text: string, pending = false): ChatMessage => ({
  id,
  role: 'assistant',
  parts: [{ type: 'text', text }],
  pending
})

afterEach(() => resetQueuedPromptBubbles())

describe('queued prompt bubbles', () => {
  it('hands over the bubble once its admission starts, matched by input id', () => {
    parkQueuedPromptBubble('sub-1', () => user('user-sub-1', 'look at this', { attachmentRefs: ['@image:a.png'] }))

    expect(takeStartedQueuedPromptBubbles([{ admission_id: 'adm-9', input_id: 'sub-1', status: 'queued' }])).toEqual([])

    const started = takeStartedQueuedPromptBubbles([{ admission_id: 'adm-9', input_id: 'sub-1', status: 'started' }])

    expect(started.map(message => [message.id, message.attachmentRefs])).toEqual([['user-sub-1', ['@image:a.png']]])
    // Taken: a later snapshot that still lists it running draws nothing twice.
    expect(takeStartedQueuedPromptBubbles([{ admission_id: 'adm-9', input_id: 'sub-1', status: 'started' }])).toEqual(
      []
    )
  })

  it('builds the bubble when its turn starts, so it carries refs synced after the send', () => {
    let refs = ['blob:local']
    parkQueuedPromptBubble('sub-1', () => user('user-sub-1', 'x', { attachmentRefs: refs }))
    refs = ['@image:synced.png']

    expect(takeStartedQueuedPromptBubbles([{ admission_id: 'sub-1', status: 'started' }])[0].attachmentRefs).toEqual([
      '@image:synced.png'
    ])
  })

  it('keeps a steer in transfer parked, and never parks a hidden note or a dropped send', () => {
    parkQueuedPromptBubble('steer', () => user('user-steer', 's'))
    parkQueuedPromptBubble('hidden', () => user('user-hidden', 'h'), 'hidden')
    parkQueuedPromptBubble('failed', () => user('user-failed', 'f'))
    dropQueuedPromptBubble('failed')

    const rows = [
      { admission_id: 'steer', status: 'started', steering: true },
      { admission_id: 'hidden', status: 'started' },
      { admission_id: 'failed', status: 'started' }
    ]

    expect(takeStartedQueuedPromptBubbles(rows)).toEqual([])
    expect(takeStartedQueuedPromptBubbles([{ admission_id: 'steer', status: 'started' }])).toHaveLength(1)
  })

  it('draws the prompt after the previous turn and ahead of its own streaming reply', () => {
    const bubble = user('user-sub-1', 'look at this')
    const before = [user('user-a', 'first'), assistant('assistant-a', 'Operation interrupted.')]

    expect(withStartedQueuedPrompts(before, [bubble]).map(message => message.id)).toEqual([
      'user-a',
      'assistant-a',
      'user-sub-1'
    ])

    const streaming = [...before, assistant('assistant-stream-b', 'Looking', true)]

    expect(withStartedQueuedPrompts(streaming, [bubble]).map(message => message.id)).toEqual([
      'user-a',
      'assistant-a',
      'user-sub-1',
      'assistant-stream-b'
    ])
  })

  it('leaves the thread alone when the prompt is already on screen', () => {
    const bubble = user('user-sub-1', 'look at this')
    const byId = [user('user-sub-1', 'look at this')]
    const projected = [user('user-queued-session', ' look at this ')]

    expect(withStartedQueuedPrompts(byId, [bubble])).toBe(byId)
    expect(withStartedQueuedPrompts(projected, [bubble])).toBe(projected)
  })
})
