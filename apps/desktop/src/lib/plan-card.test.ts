import { describe, expect, it } from 'vitest'

import {
  collapsedPlanPreview,
  extractPlanTitle,
  looksLikeStructuredPlan,
  planFilename,
  shouldCollapsePlan,
  stripPlanLeadingTitle
} from './plan-card'

describe('plan-card helpers', () => {
  it('extracts title, strips leading heading, and builds a slugified .md filename', () => {
    const md = '# Auth Middleware **Refactor** Plan\n\n1. Update tokens\n2. Add tests'

    expect(extractPlanTitle(md)).toBe('Auth Middleware Refactor Plan')
    expect(stripPlanLeadingTitle(md)).toBe('1. Update tokens\n2. Add tests')
    expect(planFilename(md)).toBe('auth-middleware-refactor-plan.md')
    expect(extractPlanTitle('No heading here')).toBe('Implementation plan')
    expect(planFilename('No heading here')).toBe('implementation-plan.md')
  })

  it('collapses long plans and closes open code fences in the preview', () => {
    const longPlan = ['# Big Plan', ...Array.from({ length: 25 }, (_, i) => `${i + 1}. Step ${i + 1}`)].join('\n')

    expect(shouldCollapsePlan('# Short\n1. A')).toBe(false)
    expect(shouldCollapsePlan(longPlan)).toBe(true)

    const withOpenFence = [
      '# Code Plan',
      '```ts',
      'const a = 1',
      'const b = 2',
      'const c = 3',
      'const d = 4',
      '```'
    ].join('\n')
    const preview = collapsedPlanPreview(withOpenFence, 3)

    expect(preview.match(/```/g)?.length).toBe(2)
  })

  it('detects structured implementation plans without false-positiving on ordinary replies', () => {
    const realPlan = [
      '## Implementation Plan: Ship Indicators',
      '',
      '1. Add semantic color tones (`destructive`, `ready`, `warning`, `action`, `quiet`) to the header Ship button so urgent states jump out immediately.',
      '2. Upgrade Inbox PR hints with failing and running check counts plus colored +/- diff tallies.',
      '3. Mount a compact git and PR strip directly above the composer when dirty files or open PRs exist.'
    ].join('\n')

    const ordinaryReply = '## Summary\n\n1. One\n2. Two\n3. Three\n' + 'x'.repeat(260)
    const fencedPlan = '```plan\n# Plan\n1. A\n2. B\n3. C\n' + 'x'.repeat(260) + '\n```'

    expect(looksLikeStructuredPlan(realPlan)).toBe(true)
    expect(looksLikeStructuredPlan(ordinaryReply)).toBe(false)
    expect(looksLikeStructuredPlan(fencedPlan)).toBe(false)
    expect(looksLikeStructuredPlan('# Plan\n1. Too short')).toBe(false)
  })
})
