import { type RefObject, useLayoutEffect, useRef, useState } from 'react'

import { useStoreSelector } from '@/lib/use-session-slice'
import { $findInPage } from '@/store/find-in-page'

// An estimate is only charged until the first time a turn enters the window.
const ESTIMATE = 320
const OVERSCAN = 2
const SHORT_PAGE = 6

interface MountedTurn {
  index: number
  gap: number
}

interface WindowOptions {
  keys: readonly string[]
  viewport: RefObject<HTMLElement | null>
  content: RefObject<HTMLElement | null>
  paneVisible: boolean
  sessionKey?: string | null
}

interface TurnPage {
  sessionKey?: string | null
  keys: readonly string[]
  heights: Map<string, number>
  turns: MountedTurn[]
  anchor?: { index: number; offset: number } | 'bottom'
}

function offsetsFor(keys: readonly string[], heights: Map<string, number>, origin = 0) {
  const offsets = [origin]
  for (const key of keys) {
    offsets.push(offsets[offsets.length - 1] + (heights.get(key) ?? ESTIMATE))
  }
  return offsets
}

function indexAt(offsets: readonly number[], y: number) {
  let left = 0
  let right = offsets.length - 1
  while (left + 1 < right) {
    const mid = (left + right) >>> 1
    if (offsets[mid] <= y) {
      left = mid
    } else {
      right = mid
    }
  }
  return left
}

function mountedTurns(indices: number[], offsets: readonly number[]): MountedTurn[] {
  return indices.map((index, i) => ({ index, gap: offsets[index] - offsets[i ? indices[i - 1] + 1 : 0] }))
}

// Remap by durable row key, not position: prepending a page only grows the
// top spacer. The list's existing prepend/restore effect owns that scroll.
function pageFor(keys: readonly string[], sessionKey: WindowOptions['sessionKey'], previous?: TurnPage): TurnPage {
  const heights = new Map<string, number>()
  const retained = new Set<string>()
  if (previous && previous.sessionKey === sessionKey) {
    for (const key of keys) {
      const size = previous.heights.get(key)
      if (size) {
        heights.set(key, size)
      }
    }
    for (const turn of previous.turns) {
      const key = previous.keys[turn.index]
      // Only carry a tail that was part of a measured window. Otherwise a
      // hidden pane (no layout observer) would collect every appended turn.
      if (turn.index !== previous.keys.length - 1 || previous.heights.has(key)) {
        retained.add(key)
      }
    }
  }
  const indices: number[] = []
  for (let i = 0; i < keys.length; i++) {
    if (keys.length <= SHORT_PAGE || retained.has(keys[i]) || i === keys.length - 1) {
      indices.push(i)
    }
  }
  if (indices.length === 1 && keys.length > 1) {
    indices.unshift(keys.length - 2)
  }
  return { sessionKey, keys, heights, turns: mountedTurns(indices, offsetsFor(keys, heights)) }
}

// The branch marker is a sibling of its turn, between it and any spacer.
// Charge its full footprint (including margins) to that turn; mistaking the
// divider for the leading spacer would count the entire gap twice.
function beforeTurn(row: HTMLElement) {
  const previous = row.previousElementSibling
  return previous?.getAttribute('data-slot') === 'branch-fork-marker' ? previous.previousElementSibling : previous
}

function measureTurns(page: TurnPage, rows: HTMLElement[]) {
  rows.forEach((row, i) => {
    const { index } = page.turns[i]
    const before = beforeTurn(row)
    const divider =
      index && before instanceof HTMLElement && before !== row.previousElementSibling
        ? row.offsetTop - before.offsetTop - before.offsetHeight
        : 0
    const size = row.offsetHeight + divider
    if (size > 0) {
      page.heights.set(page.keys[index], size)
    }
  })
  const first = rows[0]
  const origin = page.turns[0].gap ? (beforeTurn(first) as HTMLElement).offsetTop : first.offsetTop
  return offsetsFor(page.keys, page.heights, origin)
}

function windowIndices(page: TurnPage, start: number, end: number, rows: HTMLElement[]) {
  // Don't move or clone the DOM nodes backing a browser selection. Retain
  // only those rows, not the whole distance back to the selection.
  const indices = new Set<number>()
  for (let index = start; index < end; index++) {
    indices.add(index)
  }
  indices.add(page.keys.length - 1)
  const doc = rows[0].ownerDocument
  const selection = doc.getSelection()
  const activeElement = doc.activeElement
  const range = selection && !selection.isCollapsed && selection.rangeCount ? selection.getRangeAt(0) : null
  rows.forEach((row, i) => {
    const turn = page.turns[i]
    if (range?.intersectsNode(row) || row.contains(activeElement)) {
      indices.add(turn.index)
    }
    // A drag or Select All can cross a gap. Fill just the selected interval
    // so the native range copies its text, including the leading spacer.
    const spacer = range && turn.gap ? beforeTurn(row) : null
    if (range && spacer && range.intersectsNode(spacer)) {
      for (let j = i ? page.turns[i - 1].index + 1 : 0; j < turn.index; j++) {
        indices.add(j)
      }
    }
  })
  return [...indices].sort((a, b) => a - b)
}

// A range change can replace estimates *above* the first visible row. Restore
// that row's inset, not a cumulative delta: native anchoring may already have
// applied part (or all) of the correction while reading history.
function correctAnchor(el: HTMLElement, anchor: TurnPage['anchor'], offsets: number[]) {
  if (!anchor) {
    return
  }
  const top =
    anchor === 'bottom'
      ? el.scrollHeight - el.clientHeight
      : offsets[anchor.index] + Math.min(anchor.offset, offsets[anchor.index + 1] - offsets[anchor.index] - 1)
  if (Math.abs(el.scrollTop - top) > 0.5) {
    el.scrollTop = top
  }
}

/** Whole turns in natural flow preserve sticky positioning and the scroller's
 * composer/approval clearance. Only range changes go through React. */
export function useTurnWindow({ keys, viewport, content, paneVisible, sessionKey }: WindowOptions) {
  const finding = useStoreSelector($findInPage, state => state.active)
  const hidden = useRef(false)
  const measured = useRef<TurnPage | null>(null)
  const collapsed = useRef<TurnPage | null>(null)
  const [previous, setPage] = useState(() => pageFor(keys, sessionKey))
  const page =
    previous.keys === keys && previous.sessionKey === sessionKey ? previous : pageFor(keys, sessionKey, previous)
  if (page !== previous) {
    setPage(page)
  }
  useLayoutEffect(() => {
    const el = viewport.current
    const host = content.current
    const reveal = hidden.current && paneVisible
    hidden.current = !paneVisible
    // The find bar can outlive this tab. Restore its last viewport window
    // on hide, without measuring the background pane or waiting for a scroll.
    if (!paneVisible && collapsed.current?.keys === page.keys) {
      setPage(collapsed.current)
      collapsed.current = null
    }
    if (!el || !host || !paneVisible || page.keys.length <= SHORT_PAGE) {
      return
    }
    const rows = Array.from(host.children).filter(
      (node): node is HTMLElement => node instanceof HTMLElement && node.dataset.slot === 'aui_message-group'
    )
    // Rebuild the prefix table only on measurement, not per scroll event.
    let offsets: number[] = []
    const update = () => {
      if (!offsets.length) {
        return
      }
      const top = el.scrollTop
      const bottom = top + el.clientHeight
      const index = indexAt(offsets, top)
      // Find walks text nodes; timeline reveal resolves a DOM id. Only
      // these explicit interactions need the whole logical page.
      const expanded = finding || el.hasAttribute('data-timeline-jumping')
      const start = Math.max(0, index - OVERSCAN)
      const end = Math.min(page.keys.length, indexAt(offsets, bottom) + 1 + OVERSCAN)
      const indices = windowIndices(page, start, end, rows)
      collapsed.current = expanded ? { ...page, turns: mountedTurns(indices, offsets), anchor: undefined } : null
      if (expanded && page.turns.length === page.keys.length) {
        return
      }
      if (!expanded && indices.length === page.turns.length && indices.every((i, n) => page.turns[n].index === i)) {
        return
      }
      const anchor = bottom >= el.scrollHeight - 1 ? 'bottom' : { index, offset: top - offsets[index] }
      const turns = expanded ? page.keys.map((_, index) => ({ index, gap: 0 })) : mountedTurns(indices, offsets)
      setPage({ ...page, turns, anchor })
    }
    const sync = () => {
      offsets = measureTurns(page, rows)
      if (measured.current !== page) {
        measured.current = page
        correctAnchor(el, page.anchor, offsets)
      }
      update()
    }
    // Match the restore loop: a retained pane must not dirty layout in
    // the reveal commit. Its first frame applies the target before this read.
    const frame = reveal ? requestAnimationFrame(sync) : 0
    if (!reveal) {
      sync()
    }
    const observer = new ResizeObserver(sync)
    observer.observe(el)
    for (const row of rows) {
      observer.observe(row)
    }
    const jump = new MutationObserver(update)
    jump.observe(el, { attributes: true, attributeFilter: ['data-timeline-jumping'] })
    el.addEventListener('scroll', update, { passive: true })
    el.ownerDocument.addEventListener('selectionchange', update)
    return () => {
      cancelAnimationFrame(frame)
      jump.disconnect()
      observer.disconnect()
      el.removeEventListener('scroll', update)
      el.ownerDocument.removeEventListener('selectionchange', update)
    }
  }, [page, viewport, content, paneVisible, finding])

  return page.turns
}
