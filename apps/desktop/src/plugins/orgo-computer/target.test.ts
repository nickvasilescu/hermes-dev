import { describe, expect, it } from 'vitest'

import { DEFAULT_COMPUTER, normalizeName, orgoUrl, parseComputerId, readTarget } from './target'

const ID = '998d119b-ab4e-41ae-aff7-673984a66521'

describe('orgo computer target', () => {
  it('takes a bare id or an orgo.ai computer link', () => {
    expect(parseComputerId(` ${ID.toUpperCase()} `)).toBe(ID)
    expect(parseComputerId(`https://www.orgo.ai/computers/${ID}?tab=screen`)).toBe(ID)
    expect(parseComputerId(`https://orgo.ai/computers/${ID}`)).toBe(ID)
  })

  it('refuses anything that is not an Orgo computer', () => {
    expect(parseComputerId(`https://evil.example/computers/${ID}`)).toBeNull()
    expect(parseComputerId(`https://notorgo.ai/computers/${ID}`)).toBeNull()
    expect(parseComputerId(`http://www.orgo.ai/computers/${ID}`)).toBeNull()
    expect(parseComputerId(`${ID}/../x`)).toBeNull()
    expect(parseComputerId('hermes-computer')).toBeNull()
    expect(parseComputerId(42)).toBeNull()
  })

  it('labels a computer by its name, else the start of its id', () => {
    expect(normalizeName('  Shared box ', ID)).toBe('Shared box')
    expect(normalizeName('', ID)).toBe('998d119b')
  })

  it('falls back to the shared computer for missing, old or broken storage', () => {
    expect(readTarget(null)).toEqual(DEFAULT_COMPUTER)
    // What the pc.new-backed version stored.
    expect(readTarget({ appUrl: 'http://localhost:3100', slug: 'hermes-computer' })).toEqual(DEFAULT_COMPUTER)
    expect(readTarget({ computerId: ID.toUpperCase(), name: 'box' })).toEqual({ computerId: ID, name: 'box' })
  })

  it("opens the computer's page on orgo.ai", () => {
    expect(orgoUrl(DEFAULT_COMPUTER)).toBe(`https://www.orgo.ai/computers/${ID}`)
  })
})
