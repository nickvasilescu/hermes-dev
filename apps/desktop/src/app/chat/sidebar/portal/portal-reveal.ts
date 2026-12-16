import { type RefObject, useEffect, useRef } from 'react'

/** How long a just-selected row keeps itself in view while the sidebar settles: the agents list
 *  shares its height with the sections under it, which grow and shrink as the new chat loads. */
const SETTLE_MS = 2000

/** The nearest ancestor that scrolls vertically: the sidebar's own list, never the window. */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  for (let node = el.parentElement; node; node = node.parentElement) {
    if (/(auto|scroll)/.test(getComputedStyle(node).overflowY)) {
      return node
    }
  }

  return null
}

/** Scroll only `el`'s scroller, and only when `el` is not fully in view; it then lands in the
 *  middle, so the list's height changing a little afterwards cannot push it back out. */
export function revealInScroller(el: HTMLElement, scroller = scrollerOf(el)): void {
  if (!scroller) {
    return
  }

  const box = el.getBoundingClientRect()
  const view = scroller.getBoundingClientRect()

  if (box.top >= view.top && box.bottom <= view.bottom) {
    return
  }

  scroller.scrollTop += box.top - view.top - (view.height - box.height) / 2
}

/** A row that becomes the selected agent scrolls itself into the sidebar's view: a new agent
 *  sorts wherever its name lands, often below the fold, and opening its chat used to leave the
 *  selected row out of sight. Already-visible rows do not move, and the list stops following
 *  the row the moment the user scrolls it themselves.
 *
 *  The check waits for the row's first IntersectionObserver delivery, which lands after the
 *  browser's own style and layout pass: reading styles and boxes inside the selecting commit
 *  forced a full-document style recalc and layout on every chat switch. */
export function useRevealWhenSelected<T extends HTMLElement>(selected: boolean): RefObject<null | T> {
  const ref = useRef<null | T>(null)

  useEffect(() => {
    const el = ref.current

    if (!el || !selected) {
      return
    }

    let cleanupFollow = () => {}

    const reveal = () => {
      const scroller = scrollerOf(el)

      if (scroller) {
        revealInScroller(el, scroller)
        cleanupFollow = followWhileSettling(el, scroller)
      }
    }

    if (typeof IntersectionObserver === 'undefined') {
      reveal()

      return () => cleanupFollow()
    }

    const probe = new IntersectionObserver(() => {
      probe.disconnect()
      reveal()
    })

    probe.observe(el)

    return () => {
      probe.disconnect()
      cleanupFollow()
    }
  }, [selected])

  return ref
}

/** Keep the row in view while the list's height settles, until the user scrolls it. */
function followWhileSettling(el: HTMLElement, scroller: HTMLElement): () => void {
  if (typeof ResizeObserver === 'undefined') {
    return () => {}
  }

  const follow = new ResizeObserver(() => revealInScroller(el, scroller))
  const stop = () => follow.disconnect()
  const timer = setTimeout(stop, SETTLE_MS)
  follow.observe(scroller)
  scroller.addEventListener('wheel', stop, { once: true, passive: true })
  scroller.addEventListener('pointerdown', stop, { once: true })

  return () => {
    clearTimeout(timer)
    stop()
    scroller.removeEventListener('wheel', stop)
    scroller.removeEventListener('pointerdown', stop)
  }
}
