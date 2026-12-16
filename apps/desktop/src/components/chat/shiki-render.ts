import { highlightToHtml, highlightTokens, type ThemedToken } from './highlight-engine'
import type { HighlightTheme } from './shiki-config'
import type { DiffKind } from './shiki-diff'

interface BlockOptions {
  format: 'html'
  theme: HighlightTheme
  diffKinds?: DiffKind[]
}

export type HighlightInput = { code: string; language: string } & (BlockOptions | { format: 'tokens'; theme: string })
export type HighlightResult = string | ThemedToken[][] | null

export async function renderHighlight(input: HighlightInput): Promise<HighlightResult> {
  try {
    if (input.format === 'tokens') {
      return highlightTokens(input.code, input.language, input.theme)
    }

    return highlightToHtml(input.language, input.code, input.theme, input.diffKinds)
  } catch {
    // A bad grammar must not prevent the next block from highlighting.
    return null
  }
}
