import { afterEach, describe, expect, it } from 'vitest'

import {
  $agentTriage,
  agentQuietReason,
  attentionWakes,
  restoreAgentEntry,
  setAgentSurfacePolicy,
  settleAgent,
  snoozeAgent,
  wakeAgent
} from './agent-triage'

const NOW = Date.UTC(2026, 11, 10, 20, 0, 0)

const base = {
  attention: undefined,
  entry: undefined,
  now: NOW,
  otherContent: false,
  restingChats: 2,
  selected: false,
  triagedChats: 0
} as const

afterEach(() => $agentTriage.set({}))

describe('attentionWakes', () => {
  it('questions, approvals and failures always wake; results only under "finishes"', () => {
    for (const kind of ['approval', 'input', 'failed'] as const) {
      expect(attentionWakes(kind)).toBe(true)
    }

    expect(attentionWakes('running')).toBe(false)
    expect(attentionWakes('unread')).toBe(false)
    expect(attentionWakes('unread', 'finishes')).toBe(true)
    expect(attentionWakes(undefined)).toBe(false)
  })
})

describe('agentQuietReason', () => {
  it('a settled agent stays quiet while it works, and surfaces when it needs you', () => {
    const entry = { quietSince: NOW }

    expect(agentQuietReason({ ...base, entry })).toBe('settled')
    expect(agentQuietReason({ ...base, attention: 'running', entry })).toBe('settled')
    expect(agentQuietReason({ ...base, attention: 'input', entry })).toBeNull()
    expect(agentQuietReason({ ...base, attention: 'failed', entry })).toBeNull()
  })

  it('a snoozed agent returns at its wake time', () => {
    const entry = { snoozedUntil: NOW + 60_000 }

    expect(agentQuietReason({ ...base, entry })).toBe('snoozed')
    expect(agentQuietReason({ ...base, entry, now: NOW + 60_000 })).toBeNull()
  })

  it('folds on its own once every chat is settled, unless it still lists something', () => {
    const allSettled = { ...base, restingChats: 0, triagedChats: 3 }

    expect(agentQuietReason(allSettled)).toBe('all-settled')
    expect(agentQuietReason({ ...allSettled, otherContent: true })).toBeNull()
    // A brand-new agent with no chats at all is not "settled": it stays a card to start one from.
    expect(agentQuietReason({ ...base, restingChats: 0, triagedChats: 0 })).toBeNull()
  })

  it('never folds the agent on screen by itself, but an explicit Settle still does; "always" never folds', () => {
    expect(agentQuietReason({ ...base, restingChats: 0, selected: true, triagedChats: 2 })).toBeNull()
    expect(agentQuietReason({ ...base, entry: { quietSince: NOW }, selected: true })).toBe('settled')
    expect(agentQuietReason({ ...base, entry: { policy: 'always', quietSince: NOW } })).toBeNull()
    expect(agentQuietReason({ ...base, entry: { policy: 'always' }, restingChats: 0, triagedChats: 2 })).toBeNull()
  })
})

describe('agent writes', () => {
  it('settle / snooze / wake keep the surface policy, and restore puts back the exact entry', () => {
    setAgentSurfacePolicy('a', 'finishes')
    const beforeSettle = settleAgent('a', NOW)

    expect($agentTriage.get().a).toEqual({ policy: 'finishes', quietSince: NOW })

    snoozeAgent('a', NOW + 5000)
    expect($agentTriage.get().a).toEqual({ policy: 'finishes', snoozedUntil: NOW + 5000 })

    wakeAgent('a')
    expect($agentTriage.get().a).toEqual({ policy: 'finishes' })

    restoreAgentEntry('a', beforeSettle)
    expect($agentTriage.get().a).toEqual({ policy: 'finishes' })
  })

  it('drops an entry with nothing left in it', () => {
    settleAgent('b', NOW)
    wakeAgent('b')

    expect($agentTriage.get()).toEqual({})
  })
})
