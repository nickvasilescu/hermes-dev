/**
 * Reasoning-summary models (OpenAI's gpt-5.x family, and anything relaying the
 * Responses API onto the OpenAI chat wire) emit one delta per *completed*
 * summary part, each opening with a bold markdown heading:
 *
 *   **Investigating likely culprit PRs**
 *   **Inspecting message schema**
 *
 * The Responses API delimits those parts with `summary_index`; the chat wire
 * carries no such field, so concatenated deltas glue into
 * `...PRs****Inspecting...` — a `****` run markdown reads as neither a bold
 * close nor a bold open, leaving one unbroken, unspaced, half-bold paragraph.
 * The AI SDK hit the same bug (vercel/ai#6742).
 *
 * The backend now inserts the break as the deltas arrive. This repairs the text
 * we display: reasoning persisted before that fix, and any provider still
 * gluing its parts. Idempotent — a break already present is left alone.
 */

// A heading butting straight onto the previous part, in the two shapes the
// wire produces:
//   1. heading-onto-heading — `**One****Two**`, a bare `****` run.
//   2. prose-onto-heading   — `interaction!**Two**`.
// Emphasis that legitimately follows whitespace is left alone, and a heading
// must close on its own line to count as a summary part.
const GLUED_HEADING_RUN = /(?<!\*)\*{4}(?!\*)/g
// A `[^*` + newline + `]*` body never crosses a bold delimiter, so a match is
// one complete pair; `(?=\s*$)` (with `m`) honors the line-final contract
// above — an inline bold followed by more sentence (`**A**（text）…`) is left
// alone. The previous lazy any-character body spanned pair boundaries and,
// because CJK sets no inter-word spaces, fired on practically every CJK
// inline bold, splitting prose mid-sentence (#107813).
const GLUED_AFTER_PROSE = /(?<=[^\s*])(\*\*(?=[^\s*])[^*\n]*\*\*)(?=\s*$)/gm

export function separateGluedReasoningBlocks(text: string): string {
  return text.replace(GLUED_HEADING_RUN, '**\n\n**').replace(GLUED_AFTER_PROSE, '\n\n$1')
}

// Same tag set as agent/think_scrubber.py THINK_TAG_NAMES, plus desktop-only
// `scratchpad`/`analysis`. Markdown preprocessing drops these blocks from answers.
export const REASONING_TAGS = 'think|thinking|reasoning|thought|reasoning_scratchpad|scratchpad|analysis'

const INVISIBLE_CHARS = '\\u00ad\\u180e\\u200b-\\u200f\\u202a-\\u202e\\u2060-\\u2064\\ufeff'
// Unwrap exactly the tags markdown preprocessing would drop with their text (markdown-preprocess.ts
// REASONING_BLOCK_RE / OPEN_REASONING_BLOCK_RE): every closed block, and an opening tag that starts
// a line. A lone tag the model names mid-sentence ("search for `<think>` in the parser") survives
// preprocessing, so it stays. Leftover closers are dropped where they close the text or a line.
const CLOSED_BLOCK_RE = new RegExp(`<(${REASONING_TAGS})>([\\s\\S]*?)</\\1>`, 'gi')
const LINE_OPEN_TAG_RE = new RegExp(`^([ \\t${INVISIBLE_CHARS}]*)<(?:${REASONING_TAGS})>`, 'gim')
const STRAY_CLOSE_TAG_RE = new RegExp(
  `</(?:${REASONING_TAGS})>(?=[ \\t${INVISIBLE_CHARS}]*$)|^[ \\t]*</(?:${REASONING_TAGS})>`,
  'gim'
)
// Characters and markup that take up a line but paint nothing.
const INVISIBLE_RE = new RegExp(`[${INVISIBLE_CHARS}]|<!--[\\s\\S]*?-->`, 'g')

/** Reasoning as the Thought disclosure renders it. Some providers send the `<think>` wrapper inside
 * their reasoning channel; the reasoning is the text between the tags, and leaving them in let the
 * markdown preprocessing drop the whole block, so the row expanded to nothing. */
export function reasoningDisplayText(text: string): string {
  const unwrapped = text.replace(CLOSED_BLOCK_RE, '$2').replace(LINE_OPEN_TAG_RE, '$1').replace(STRAY_CLOSE_TAG_RE, '')

  return separateGluedReasoningBlocks(unwrapped.trimStart())
}

/** Whether a reasoning part has text a reader can see once rendered. A part that is only wrapper
 * tags or zero-width characters must not draw an expandable Thought row. */
export function hasReadableReasoning(text: string): boolean {
  return reasoningDisplayText(text).replace(INVISIBLE_RE, '').trim().length > 0
}

const HEADING_BOLD_RE = /^\*\*([^*\n]{3,90})\*\*$/
const HEADING_MD_RE = /^#{1,4}\s+(.{3,90})$/
const HEADLINE_MAX_CHARS = 72

/**
 * Latest bold or markdown section heading from a live reasoning stream (after bb's
 * `extractThinkingStatusLine`), so the shimmer row says e.g. "Checking auth middleware…"
 * instead of generic "Thinking". Returns null when the model wrote plain prose with no heading.
 */
export function extractThinkingHeadline(text: string): null | string {
  const lines = reasoningDisplayText(text).split('\n')

  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i]?.trim() ?? ''

    if (!line) {
      continue
    }

    const match = HEADING_BOLD_RE.exec(line) ?? HEADING_MD_RE.exec(line)

    if (!match) {
      continue
    }

    const clean = match[1]
      .replace(/[*_`]+/g, '')
      .replace(/[:.…]+$/, '')
      .trim()

    if (clean.length < 3) {
      continue
    }

    return clean.length > HEADLINE_MAX_CHARS ? `${clean.slice(0, HEADLINE_MAX_CHARS)}…` : clean
  }

  return null
}

const SNIPPET_MAX_CHARS = 160
// Heading hashes, quote marks and list bullets only: a bullet needs a following space, so the
// opening `**` of a bold line survives for InlineThoughtSnippet instead of leaking its closing half.
const SNIPPET_PREFIX_RE = /^(?:\s*(?:#+|>|[-*•](?=\s)))*\s*/

/** One readable line of reasoning (newest while live, opening once settled) with inline spans kept. */
export function reasoningSnippet(text: string, live: boolean): string {
  const lines = text
    .split('\n')
    .map(line => line.replace(SNIPPET_PREFIX_RE, '').trim())
    .filter(hasReadableReasoning)

  const line = (live ? lines.at(-1) : lines[0]) ?? ''

  return line.length > SNIPPET_MAX_CHARS ? `${line.slice(0, SNIPPET_MAX_CHARS)}…` : line
}

export interface InlineThoughtSegment {
  kind: 'bold' | 'code' | 'text'
  text: string
}

const INLINE_SNIPPET_RE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g

// An unpaired marker (a span cut by the snippet cap, a stray emphasis star) is markup, not text.
const STRAY_MARKUP_RE = /\*+|`/g

const textSegment = (text: string): InlineThoughtSegment => ({ kind: 'text', text: text.replace(STRAY_MARKUP_RE, '') })

/** Parse inline `code` and **bold** spans for a collapsed 1-line thought preview (after T3). */
export function parseInlineThoughtSnippet(line: string): InlineThoughtSegment[] {
  const segments: InlineThoughtSegment[] = []
  let lastIndex = 0

  for (const match of line.matchAll(INLINE_SNIPPET_RE)) {
    const index = match.index ?? 0

    if (index > lastIndex) {
      segments.push(textSegment(line.slice(lastIndex, index)))
    }

    if (match[1] !== undefined) {
      segments.push({ kind: 'code', text: match[1] })
    } else if (match[2] !== undefined) {
      segments.push({ kind: 'bold', text: match[2] })
    }

    lastIndex = index + match[0].length
  }

  if (lastIndex < line.length) {
    segments.push(textSegment(line.slice(lastIndex)))
  }

  return segments.length > 0 ? segments : [textSegment(line)]
}
