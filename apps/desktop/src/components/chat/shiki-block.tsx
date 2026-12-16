'use client'

import { type ReactNode, useEffect, useMemo, useState } from 'react'

import { highlightScope, type HighlightTheme, SHIKI_THEME } from '@/components/chat/shiki-config'
import { highlightCache, highlightCacheKey } from '@/components/chat/shiki-highlight-cache'

import type { DiffKind } from './shiki-diff'
import { PlainShiki } from './shiki-plain'
import type { HighlightInput, HighlightResult } from './shiki-render'
import { requestHighlight } from './shiki-worker-client'

// Scrolling past a fence or quickly switching chats should not start work.
const HIGHLIGHT_DELAY_MS = 120

// Two copies of the same fence can reach the viewport before the first one
// finishes. Share only the pending work; completed HTML lives in the LRU.
const inFlight = new Map<string, Promise<HighlightResult>>()

function highlightOnce(key: string, input: HighlightInput) {
  const cached = highlightCache.get(key)

  if (cached !== undefined) {
    return Promise.resolve(cached)
  }

  const pending = inFlight.get(key)

  if (pending) {
    return pending
  }

  const job = requestHighlight(input).finally(() => inFlight.delete(key))
  inFlight.set(key, job)

  return job
}

export interface CachedShikiBlockProps {
  language: string
  code: string
  /** Theme override; defaults to the shared SHIKI_THEME. */
  theme?: HighlightTheme
}

export default function CachedShikiBlock({
  language,
  code,
  theme = SHIKI_THEME,
  diffKinds,
  fallback
}: CachedShikiBlockProps & { diffKinds?: DiffKind[]; fallback?: ReactNode }) {
  const cacheKey = useMemo(() => {
    const scope = highlightScope(theme)

    return highlightCacheKey(diffKinds ? `${scope}:diff:${diffKinds.join(',')}` : scope, language, code)
  }, [language, code, theme, diffKinds])

  const cached = useMemo(() => highlightCache.get(cacheKey), [cacheKey])
  const [rendered, setRendered] = useState<{ cacheKey: string; html: string }>()
  // React may reuse the block while another request is in flight. Never show
  // the previous source or theme during the new block's debounce.
  const html = cached ?? (rendered?.cacheKey === cacheKey ? rendered.html : undefined)

  useEffect(() => {
    let cancelled = false

    // Cache hit — no highlighter work at all. This is the warm-switch path:
    // the previous visit already rendered this block, so paint it again.
    if (cached !== undefined || /^(?:text|plaintext|txt)?$/i.test(language)) {
      return
    }

    const timer = window.setTimeout(() => {
      void highlightOnce(cacheKey, {
        format: 'html',
        language,
        code,
        theme,
        diffKinds
      }).then(result => {
        if (!cancelled && typeof result === 'string') {
          highlightCache.set(cacheKey, result)
          setRendered({ cacheKey, html: result })
        }
      })
    }, HIGHLIGHT_DELAY_MS)

    return () => {
      cancelled = true
      window.clearTimeout(timer)
    }
  }, [cached, cacheKey, code, language, theme, diffKinds])

  if (html === undefined) {
    // Keep the same pre/code geometry during the debounce. An empty render
    // collapses every cold code card, then shifts the transcript when color
    // arrives. React escapes the payload; only highlighting uses cached HTML.
    return fallback ?? <PlainShiki code={code} />
  }

  return <div className="rs-root not-prose" dangerouslySetInnerHTML={{ __html: html }} data-testid="shiki-container" />
}
