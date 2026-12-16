import { describe, expect, it } from 'vitest'

import type { ChatMessage } from '@/lib/chat-messages'

import { transcriptMarkdown, transcriptTurns } from './session-transcript-text'

const message = (role: ChatMessage['role'], text: string, extra: Partial<ChatMessage> = {}): ChatMessage => ({
  id: `${role}-${text}`,
  parts: text ? [{ text, type: 'text' }] : [],
  role,
  ...extra
})

describe('transcriptTurns', () => {
  it('keeps what the user and the agent said, without tool rows, hidden turns or empty bubbles', () => {
    const turns = transcriptTurns([
      message('system', 'You are Hermes'),
      message('user', 'Fix the login bug'),
      message('assistant', ''),
      message('tool', 'grep output'),
      message('user', 'internal nudge', { hidden: true }),
      message('assistant', 'Fixed in auth.ts')
    ])

    expect(turns).toEqual([
      { role: 'user', text: 'Fix the login bug' },
      { role: 'assistant', text: 'Fixed in auth.ts' }
    ])
  })

  it('reads a reply split across tool rounds as one turn', () => {
    const turns = transcriptTurns([
      message('user', 'Ship it'),
      message('assistant', 'Running the tests.'),
      message('tool', 'ok'),
      message('assistant', 'All green, pushed.')
    ])

    expect(turns).toEqual([
      { role: 'user', text: 'Ship it' },
      { role: 'assistant', text: 'Running the tests.\n\nAll green, pushed.' }
    ])
  })
})

describe('transcriptMarkdown', () => {
  it('labels each turn and separates them', () => {
    expect(
      transcriptMarkdown([
        { role: 'user', text: 'Hi' },
        { role: 'assistant', text: 'Hello' }
      ])
    ).toBe('**You:**\n\nHi\n\n---\n\n**Agent:**\n\nHello')
  })
})
