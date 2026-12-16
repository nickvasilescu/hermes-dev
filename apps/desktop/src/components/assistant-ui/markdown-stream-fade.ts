import { useAui } from '@assistant-ui/react'
import { use, useCallback } from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { isElementInHiddenPane } from '@/components/pane-shell/pane-visibility'
import { matchesQuery, prefersReducedMotion } from '@/hooks/use-media-query'
import { LruCache } from '@/lib/lru-cache'
import { RENDERER_ANIMATIONS_PAUSED_ATTRIBUTE } from '@/lib/renderer-loop-pause'
import { portalPresentation } from '@/store/shell-presentation'

import { TranscriptRowKeysContext } from './thread/row-keys'

// Only a live text part attaches this ref. Keep identities, never reply text
// or nodes, across thread switches and virtualized remounts.
const shownParts = new LruCache<string, true>(2048)

export function useStreamingBlockFade() {
  const aui = useAui()
  const view = useSessionView()
  const rows = use(TranscriptRowKeysContext)

  return useCallback(
    (surface: HTMLDivElement | null) => {
      const root = surface?.firstElementChild
      const query = aui.part.source ? aui.part.query : null
      if (!root || query?.type !== 'index' || !portalPresentation()) {
        return
      }

      const scope = view.$transcriptStoredId.get() || view.$runtimeId.get()
      const message = rows.keyFor(aui.message().getState().id)
      return fadeStreamingBlocks(root, `${scope}:${message}:${query.index}`)
    },
    [aui, rows, view]
  )
}

// Streamdown renders blocks directly in one div inside the assistant-ui surface.
// Observe that one child list only: text deltas, inline markup and highlighting
// never wake the observer. A repaired tail can replace its element in place.
function fadeStreamingBlocks(root: Element, key: string) {
  let shown = shownParts.has(key) ? root.childElementCount : 0
  shownParts.set(key, true)

  const reveal = () => {
    const start = shown
    shown = Math.max(shown, root.childElementCount)
    if (
      start === shown ||
      !portalPresentation() ||
      isElementInHiddenPane(root) ||
      root.ownerDocument.documentElement.hasAttribute(RENDERER_ANIMATIONS_PAUSED_ATTRIBUTE) ||
      prefersReducedMotion() ||
      matchesQuery('(forced-colors: active)')
    ) {
      return
    }

    for (let i = start; i < shown; i++) {
      root.children[i].animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 600, easing: 'ease-out' })
    }
  }

  reveal()
  const observer = new MutationObserver(reveal)
  observer.observe(root, { childList: true })
  return () => observer.disconnect()
}
