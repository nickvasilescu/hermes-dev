import { vi } from 'vitest'

import { type HighlightInput, renderHighlight } from './shiki-render'

// jsdom has no Worker. Exercise the real lexer behind the simulated message
// boundary, so counts reflect requests and assertions see actual markup.
export const highlight = vi.fn(renderHighlight)

export class StubShikiWorker {
  onmessage?: (event: MessageEvent) => void

  async postMessage(input: HighlightInput & { id: number }) {
    const result = await highlight(input)
    this.onmessage?.(new MessageEvent('message', { data: { id: input.id, result } }))
  }
}
