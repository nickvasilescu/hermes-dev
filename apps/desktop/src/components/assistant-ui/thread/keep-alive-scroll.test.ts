import { describe, expect, it } from 'vitest'

import { isHiddenScrollPreserved } from './keep-alive-scroll'

describe('isHiddenScrollPreserved', () => {
  const base = {
    budget: 120,
    key: 's1',
    signature: 'sig-1',
    storageKey: 'scroll:default'
  }

  it('reveals without a mask when session, turns, and budget stayed intact while hidden', () => {
    expect(isHiddenScrollPreserved(base, { ...base }, true)).toBe(true)
    expect(isHiddenScrollPreserved(base, { ...base, budget: 240 }, true)).toBe(true)
  })

  it('re-arms the mask when the transcript, budget, scope, or groups changed while hidden', () => {
    expect(isHiddenScrollPreserved(null, base, true)).toBe(false)
    expect(isHiddenScrollPreserved(base, { ...base, signature: 'sig-2' }, true)).toBe(false)
    expect(isHiddenScrollPreserved(base, { ...base, budget: 80 }, true)).toBe(false)
    expect(isHiddenScrollPreserved(base, { ...base, key: 's2' }, true)).toBe(false)
    expect(isHiddenScrollPreserved(base, { ...base, storageKey: 'scroll:work' }, true)).toBe(false)
    expect(isHiddenScrollPreserved(base, base, false)).toBe(false)
  })
})
