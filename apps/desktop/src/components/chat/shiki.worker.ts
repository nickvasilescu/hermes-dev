import { type HighlightInput, renderHighlight } from './shiki-render'

self.onmessage = async ({ data }: MessageEvent<HighlightInput & { id: number }>) => {
  self.postMessage({ id: data.id, result: await renderHighlight(data) })
}
