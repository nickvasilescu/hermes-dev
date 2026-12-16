import { useLayoutEffect, useRef } from 'react'

import { useThreadPromptPin } from '@/components/assistant-ui/thread/message-mode'
import { THREAD_SCROLL_BOTTOM, type ThreadScrollState } from '@/store/thread-scroll'

import type { MessageGroup } from './list'
import type { ThreadPinOptions } from './use-thread-resize-pin'

interface PromptAnchorOptions extends ThreadPinOptions {
  groupKeys: readonly string[]
  isRunning: boolean
  sessionKey: string | null | undefined
  sessionLoading: boolean
  storageKey: string
  tail: MessageGroup | undefined
}

/** Give the new turn the space below the sticky header. Its natural height takes over as the
 * reply fills it, so the existing bottom lock owns both phases, including scroll-away. */
function reserveTurnSpace(
  viewport: HTMLElement,
  content: HTMLElement,
  group: HTMLElement,
  clearance: HTMLElement | null
) {
  const fit = () => {
    const header = Number.parseFloat(getComputedStyle(content).paddingTop) || 0
    const room = viewport.clientHeight - header - (clearance?.clientHeight ?? 0)
    group.style.minHeight = `${Math.max(0, room)}px`
  }

  // The group includes the reserve, the pair inside it does not. Cache their content
  // boxes so saving an offset on hide never has to lay out a skipped transcript.
  const pair = group.firstElementChild
  let turnHeight = 0
  let pairHeight = 0
  const sizes = new ResizeObserver(entries => {
    let resized = false
    for (const entry of entries) {
      if (entry.target === group) {
        turnHeight = entry.contentRect.height
      } else if (entry.target === pair) {
        pairHeight = entry.contentRect.height
      } else {
        resized = true
      }
    }

    if (resized) {
      fit()
    }
  })

  fit()
  sizes.observe(viewport)
  sizes.observe(group)
  if (pair) {
    sizes.observe(pair)
  }
  if (clearance) {
    sizes.observe(clearance)
  }

  const release = () => {
    sizes.disconnect()
    group.style.removeProperty('min-height')
  }

  return { release, space: () => Math.max(0, turnHeight - pairHeight) }
}

type PromptAnchor = ReturnType<typeof reserveTurnSpace>

export function withoutPromptSpace(state: ThreadScrollState, anchor: PromptAnchor | null): ThreadScrollState {
  if (!anchor || state.kind === 'bottom') {
    return state
  }

  const fromBottom = state.fromBottom - anchor.space()
  return fromBottom > 0 ? { kind: 'offset', fromBottom } : THREAD_SCROLL_BOTTOM
}

export function usePortalPromptAnchor({
  clearanceRef,
  groupKeys,
  isHistorical,
  isRunning,
  isSelecting,
  loadSettledRef,
  paneVisible,
  portal,
  sessionKey,
  sessionLoading,
  stick,
  storageKey,
  tail
}: PromptAnchorOptions) {
  const { contentRef, scrollRef, state } = stick
  const pinned = useThreadPromptPin()
  const enabled = portal && paneVisible && !isHistorical && !sessionLoading && pinned
  const promptId = tail?.kind === 'turn' ? tail.id : null
  const tailRef = useRef<HTMLDivElement>(null)
  const anchorRef = useRef<PromptAnchor | null>(null)
  const prior = useRef<{ key: string; sessionKey: typeof sessionKey; storageKey: string } | null>(null)
  const key = groupKeys.at(-1)
  const precedingKey = groupKeys.at(-2)

  useLayoutEffect(() => {
    // Keep the outgoing measurement through the restore effect's record-on-cleanup.
    anchorRef.current = null
    const previous = prior.current
    prior.current = enabled && key ? { key, sessionKey, storageKey } : null

    // submit.ts seeds user-<submissionId>. Require an append to the same settled visit, not
    // a running transcript arriving on mount, a page replacement or a stored-row id swap.
    if (
      !prior.current ||
      !previous ||
      previous.sessionKey !== sessionKey ||
      previous.storageKey !== storageKey ||
      previous.key !== precedingKey ||
      !promptId?.startsWith('user-') ||
      !isRunning ||
      !loadSettledRef.current ||
      !state.isAtBottom
    ) {
      return
    }

    const viewport = scrollRef.current
    const content = contentRef.current
    const group = tailRef.current
    if (!viewport || !content || !group || viewport.hasAttribute('data-editing') || isSelecting(viewport)) {
      return
    }

    const anchor = reserveTurnSpace(viewport, content, group, clearanceRef.current)
    anchorRef.current = anchor

    return anchor.release
  }, [
    clearanceRef,
    contentRef,
    enabled,
    isRunning,
    isSelecting,
    key,
    loadSettledRef,
    precedingKey,
    promptId,
    scrollRef,
    sessionKey,
    state,
    storageKey
  ])

  return { anchorRef, tailRef }
}
