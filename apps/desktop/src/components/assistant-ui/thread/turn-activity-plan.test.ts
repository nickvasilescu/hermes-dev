// @vitest-environment jsdom
import type { ThreadMessage } from '@assistant-ui/react'
import { expect, it } from 'vitest'

import { assistantMessage } from '../test-utils'

import { activitySelector } from './turn-activity-plan'

function call(id: string, result?: unknown, toolName = 'terminal') {
  return { type: 'tool-call', toolCallId: id, toolName, args: { command: 'npm test' }, argsText: '{}', result }
}

function response(...content: unknown[]) {
  return { ...assistantMessage(), id: 'answer', content, status: { type: 'running' } } as ThreadMessage
}

const success = call('done', { exit_code: 0 })
const pending = call('pending')
const failed = call('failed', { exit_code: 1 })
const question = call('ask', undefined, 'clarify')
const thought = { type: 'reasoning', text: 'Reviewing the tests. This is the rest.' }

it.each(['hide-successful', 'hide-all', 'zen'] as const)(
  'keeps questions visible, streams active calls, and folds failures only in quiet modes: %s',
  visibility => {
    const select = activitySelector(['answer'], { active: true, reasoning: true, tools: true, visibility })
    const layout = select([response(success, failed, question, pending)])
    const visible = visibility === 'hide-successful' ? [1, 2] : [2]
    expect(layout.parts.get('answer')).toEqual(visible)
    expect(layout.live?.entries.length ?? 0).toBe(1)
    const settled = select([response(success, failed, question)])
    expect(settled.parts.get('answer')).toEqual(visible)
    expect(settled.live).toBeUndefined()
  }
)

it.each(['hide-all', 'zen'] as const)(
  'streams thoughts and pending calls through live without leaking settled rows in %s',
  visibility => {
    const select = activitySelector(['answer'], { active: true, reasoning: true, tools: true, visibility })
    const thinking = select([response(thought)])
    expect(thinking.parts.get('answer')).toEqual([])
    expect(thinking.live?.entries).toHaveLength(1)
    expect(select([response({ ...thought, text: thought.text + ' Extra detail.' })])).toBe(thinking)

    const secondPending = call('pending-2', undefined, 'read_file')
    const running = select([response(thought, pending, secondPending)])
    expect(running.parts.get('answer')).toEqual([])
    expect(running.live?.entries.at(-1)).toMatchObject({ kind: 'tool', pending: true })

    const partial = select([response(thought, pending, { ...secondPending, result: { content: 'ok' } })])
    expect(partial.parts.get('answer')).toEqual([])
    expect(partial.live?.entries).toHaveLength(1)
    expect(partial.live?.entries[0]).toMatchObject({ kind: 'tool', pending: true })

    const between = select([response(thought, { ...pending, result: { exit_code: 0 } })])
    expect(between.parts.get('answer')).toEqual([])
    expect(between.live).toBeUndefined()

    const nextThought = { type: 'reasoning', text: 'Next step ready.' }
    const resumed = select([response(thought, { ...pending, result: { exit_code: 0 } }, nextThought)])
    expect(resumed.parts.get('answer')).toEqual([])
    expect(resumed.live?.entries).toEqual([{ kind: 'thought', preview: 'Next step ready.', id: 'answer', index: 2 }])
  }
)

it('does not replan a stable turn on each text or reasoning delta', () => {
  const select = activitySelector(['answer'], { active: true, reasoning: true, tools: true, visibility: 'all' })
  const first = select([response(success, thought)])
  expect(select([response(success, { ...thought, text: thought.text + ' More.' })])).toBe(first)
  const reply = select([response(success, thought, { type: 'text', text: 'Answer' })])
  expect(reply.live).toBeUndefined()
  expect(select([response(success, thought, { type: 'text', text: 'Answer continued' })])).toBe(reply)
})

it('does not promote labeled process polls or sealed missing results to controls', () => {
  const select = activitySelector(['answer'], { active: false, reasoning: true, tools: true, visibility: 'hide-all' })
  const poll = {
    ...call('poll', {}, 'tool_call'),
    args: { hermes_tool_labels: [{ app: 'Process', text: 'Polling process' }] }
  }
  expect(select([response(poll, { ...question, completedAt: 1 })]).parts.get('answer')).toEqual([])
})
