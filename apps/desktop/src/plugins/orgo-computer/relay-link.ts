/**
 * The two ways a viewer reaches the computer's relay. Direct first: a WebRTC data channel set up
 * through the computer's pc-direct signaller, peer to peer when the network allows it. The relay's
 * own WebSocket (through Orgo's public URL) is the fallback.
 */

export interface StreamLink {
  close: (code?: number, reason?: string) => void
  kind: 'direct' | 'relay'
  readonly open: boolean
  send: (data: Uint8Array) => void
}

interface LinkHandlers {
  onClose: (code: number, reason: string) => void
  onMessage: (data: ArrayBuffer) => void
}

const ICE_SERVERS: RTCIceServer[] = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }]
const CONNECT_TIMEOUT_MS = 6000

/** The computer refused the viewer's grant: it ran out, or a relay that has since restarted issued it. */
export class GrantRefusedError extends Error {}

export function openRelayLink(origin: string, grant: string, path: string, handlers: LinkHandlers): StreamLink {
  const ws = new WebSocket(new URL(path, origin).href.replace(/^http/, 'ws'), ['nsl1', `bearer.${grant}`])
  ws.binaryType = 'arraybuffer'
  ws.onmessage = event => handlers.onMessage(event.data as ArrayBuffer)
  ws.onclose = event => handlers.onClose(event.code, event.reason)

  return {
    close: (code, reason) => ws.close(code, reason),
    kind: 'relay',
    get open() {
      return ws.readyState === WebSocket.OPEN
    },
    send: data => ws.send(data as Uint8Array<ArrayBuffer>)
  }
}

/** Messages over the channel arrive in parts: byte 0 is 1 on a message's last part, 0 before it. */
function reassembler(onMessage: (data: ArrayBuffer) => void) {
  let parts: Uint8Array[] = []

  return (raw: ArrayBuffer) => {
    const bytes = new Uint8Array(raw)

    if (!bytes.length) {
      return
    }

    if (bytes[0] === 1 && !parts.length) {
      return onMessage(raw.slice(1))
    }

    parts.push(bytes.subarray(1))

    if (bytes[0] !== 1) {
      return
    }

    const whole = new Uint8Array(parts.reduce((n, part) => n + part.length, 0))
    let offset = 0

    for (const part of parts) {
      whole.set(part, offset)
      offset += part.length
    }

    parts = []
    onMessage(whole.buffer)
  }
}

async function negotiate(pc: RTCPeerConnection, dc: RTCDataChannel, signalUrl: string, grant: string, path: string) {
  await pc.setLocalDescription(await pc.createOffer())
  await new Promise<void>(resolve => {
    if (pc.iceGatheringState === 'complete') {
      return resolve()
    }

    pc.addEventListener('icegatheringstatechange', () => pc.iceGatheringState === 'complete' && resolve())
    setTimeout(resolve, 1500)
  })

  const res = await fetch(`${signalUrl}/offer`, {
    body: JSON.stringify({ grant, path, sdp: pc.localDescription?.sdp, type: 'offer' }),
    headers: { 'content-type': 'application/json' },
    method: 'POST',
    signal: AbortSignal.timeout(CONNECT_TIMEOUT_MS)
  })

  // pc-direct opens the relay engine with the grant before answering. 401: the engine refused it.
  // 502: the engine hung up on it, which is what screen-relay's engine does to a grant it never
  // issued (one from before a restart). The relay's socket would refuse that grant too.
  if (res.status === 401 || res.status === 502) {
    throw new GrantRefusedError(`The computer refused the viewer pass (${res.status}).`)
  }

  const answer = (await res.json()) as { error?: string; sdp?: string }

  if (!res.ok || !answer.sdp) {
    throw new Error(answer.error || `signalling failed (${res.status})`)
  }

  await pc.setRemoteDescription({ sdp: answer.sdp, type: 'answer' })
  await new Promise<void>((resolve, reject) => {
    if (dc.readyState === 'open') {
      return resolve()
    }

    const timer = setTimeout(() => reject(new Error('direct connection timed out')), CONNECT_TIMEOUT_MS)
    dc.onopen = () => {
      clearTimeout(timer)
      resolve()
    }
    pc.addEventListener('connectionstatechange', () => {
      if (pc.connectionState === 'failed') {
        clearTimeout(timer)
        reject(new Error('direct connection failed'))
      }
    })
  })
}

export async function openDirectLink(
  signalUrl: string,
  grant: string,
  path: string,
  handlers: LinkHandlers
): Promise<StreamLink> {
  const pc = new RTCPeerConnection({ iceServers: ICE_SERVERS })
  const dc = pc.createDataChannel('relay', { ordered: true })
  dc.binaryType = 'arraybuffer'
  let open = false
  let closed = false

  const cleanup = () => {
    try {
      dc.close()
    } catch {
      // already closed
    }

    pc.close()
  }

  const finish = (code: number, reason: string) => {
    if (closed) {
      return
    }

    closed = true
    const wasOpen = open
    open = false
    cleanup()

    if (wasOpen) {
      handlers.onClose(code, reason)
    }
  }

  const receive = reassembler(handlers.onMessage)
  dc.onmessage = event => {
    if (typeof event.data !== 'string') {
      return receive(event.data as ArrayBuffer)
    }

    try {
      const notice = JSON.parse(event.data) as { close?: number; reason?: string }

      if (typeof notice.close === 'number') {
        finish(notice.close, notice.reason ?? '')
      }
    } catch {
      // not a close notice
    }
  }
  dc.onclose = () => finish(1006, 'direct channel closed')
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      finish(1006, `direct ${pc.connectionState}`)
    }
  }

  try {
    await negotiate(pc, dc, signalUrl, grant, path)
  } catch (error) {
    closed = true
    cleanup()
    throw error
  }

  open = true

  return {
    close: (code, reason) => finish(code ?? 1000, reason ?? ''),
    kind: 'direct',
    get open() {
      return open && dc.readyState === 'open'
    },
    send: data => dc.send(data as Uint8Array<ArrayBuffer>)
  }
}
