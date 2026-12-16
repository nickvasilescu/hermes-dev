/**
 * The computer's speaker, live. Orgo streams it as raw s16le PCM in 20 ms frames; each frame becomes
 * a small AudioBuffer scheduled right behind the previous one. LEAD absorbs network jitter; when
 * playback falls more than MAX_BEHIND behind (a stall, a burst after a hiccup) the queue is dropped
 * so sound stays in step with the screen. The socket URL carries the computer's password, which
 * rotates on restart, so every reconnect asks for a fresh one.
 */

const LEAD = 0.06
const MAX_BEHIND = 0.3
const RATE = 48000
const CHANNELS = 2

export type AudioState = 'off' | 'playing' | 'unavailable'

export function startComputerAudio(
  freshUrl: () => Promise<string | undefined>,
  onState: (state: AudioState) => void
): () => void {
  const ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: RATE })
  let ws: null | WebSocket = null
  let closed = false
  let nextAt = 0
  let backoff = 1000
  let retry: ReturnType<typeof setTimeout> | undefined

  const play = (data: ArrayBuffer) => {
    const pcm = new Int16Array(data)
    const frames = Math.floor(pcm.length / CHANNELS)

    if (!frames || ctx.state !== 'running') {
      return
    }

    const buffer = ctx.createBuffer(CHANNELS, frames, RATE)

    for (let c = 0; c < CHANNELS; c++) {
      const out = buffer.getChannelData(c)

      for (let i = 0; i < frames; i++) {
        out[i] = pcm[i * CHANNELS + c] / 32768
      }
    }

    const now = ctx.currentTime

    if (nextAt < now || nextAt - now > MAX_BEHIND) {
      nextAt = now + LEAD
    }

    const source = ctx.createBufferSource()
    source.buffer = buffer
    source.connect(ctx.destination)
    source.start(nextAt)
    nextAt += buffer.duration
  }

  const again = () => {
    if (!closed) {
      retry = setTimeout(connect, (backoff = Math.min(backoff * 2, 15000)))
    }
  }

  async function connect() {
    const url = await freshUrl().catch(() => undefined)

    if (closed) {
      return
    }

    if (!url) {
      onState('unavailable')

      return again()
    }

    ws = new WebSocket(url)
    ws.binaryType = 'arraybuffer'
    ws.onopen = () => {
      backoff = 1000
      onState('playing')
    }
    ws.onmessage = event => typeof event.data !== 'string' && play(event.data as ArrayBuffer)
    ws.onclose = () => {
      if (!closed) {
        onState('unavailable')
        again()
      }
    }
  }

  // The app window already had a click, so the context starts running; resume covers the rest.
  void ctx.resume().finally(connect)

  return () => {
    closed = true
    clearTimeout(retry)

    if (ws?.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'stop' }))
    }

    ws?.close()
    void ctx.close()
    onState('off')
  }
}
