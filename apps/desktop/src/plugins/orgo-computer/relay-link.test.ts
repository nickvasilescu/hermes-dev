// @vitest-environment jsdom
/**
 * pc-direct opens the relay engine with the viewer's grant before it answers an offer. Its answer
 * tells a refused grant (renew it) apart from a signaller problem (fall back to the relay socket).
 */

import { afterEach, describe, expect, it, vi } from 'vitest'

import { GrantRefusedError, openDirectLink } from './relay-link'

class FakePeer {
  iceGatheringState = 'complete'
  localDescription = { sdp: 'v=0', type: 'offer' }
  connectionState = 'new'
  addEventListener() {}
  close() {}
  createDataChannel() {
    return { close() {}, readyState: 'connecting' }
  }
  async createOffer() {
    return this.localDescription
  }
  async setLocalDescription() {}
}

afterEach(() => {
  vi.unstubAllGlobals()
})

function answerOffer(status: number, body: object) {
  vi.stubGlobal('RTCPeerConnection', FakePeer)
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' }, status }))
  )

  return openDirectLink('https://direct.example', 'g'.repeat(64), '/stream?view=1', {
    onClose: () => {},
    onMessage: () => {}
  })
}

describe('direct offer answers', () => {
  it.each([
    [401, 'engine refused (401)'],
    // screen-relay's engine hangs up on a grant it never issued; pc-direct reports that as 502.
    [502, 'socket hang up']
  ])('reads %i as a refused grant', async (status, error) => {
    await expect(answerOffer(status, { error })).rejects.toBeInstanceOf(GrantRefusedError)
  })

  it('reads a full signaller as a direct-link problem, not a grant problem', async () => {
    const failure = answerOffer(503, { error: 'too many viewers' })

    await expect(failure).rejects.toThrow('too many viewers')
    await expect(failure).rejects.not.toBeInstanceOf(GrantRefusedError)
  })
})
