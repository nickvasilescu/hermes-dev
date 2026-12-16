/**
 * One live screen on a canvas: connect through the app process's grant, draw with RelayScreen, and
 * reconnect with a fresh grant when the computer stops honouring the old one (it ran out, or the
 * relay restarted). The Computer page, the Overview preview and the take-over overlay all draw the
 * screen through this hook.
 *
 * Every live view is a full-resolution stream from the computer: its own encoder there, its own
 * decode and paints here, on the thread that runs the rest of the app. So a thumbnail streams only
 * while someone can see it (`onlyWhileSeen`) and paints only a few times a second (`maxFps`).
 */

import { host } from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'

import { RelayScreen, type ScreenStatus } from './relay-screen'

export type Bridge = NonNullable<NonNullable<Window['hermesDesktop']>['orgoStream']>

export type View = ScreenStatus | { detail: string; kind: 'failed' }

export function orgoBridge(): Bridge | undefined {
  return typeof window === 'undefined' ? undefined : window.hermesDesktop?.orgoStream
}

interface LiveCanvasOptions {
  /** Bump to reconnect (Reconnect, Take control). */
  attempt?: number
  /** Classes for the canvas: how it fits its frame. */
  canvasClassName: string
  computerId: string
  link: Bridge | undefined
  /** Paint at most this many frames a second. */
  maxFps?: number
  onView: (view: View) => void
  /** Disconnect while the canvas is off screen (a hidden pane, scrolled away) or the window is hidden. */
  onlyWhileSeen?: boolean
  /** Watch only: no input, never takes control from another viewer. */
  watch: boolean
}

/** Whether `element` has visible area on screen in a shown window; always true when not tracking. */
function useSeen(element: HTMLElement | null, track: boolean): boolean {
  const [onScreen, setOnScreen] = useState(true)
  const [windowShown, setWindowShown] = useState(true)

  useEffect(() => {
    if (!track || !element || typeof IntersectionObserver === 'undefined') {
      return
    }

    // A pane kept mounted at zero size still "intersects" edge-on, so require visible area.
    const observer = new IntersectionObserver(([entry]) =>
      setOnScreen(
        Boolean(entry?.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0)
      )
    )

    observer.observe(element)

    return () => observer.disconnect()
  }, [element, track])

  useEffect(() => {
    const page = element?.ownerDocument

    if (!track || !page) {
      return
    }

    const update = () => setWindowShown(page.visibilityState !== 'hidden')
    update()
    page.addEventListener('visibilitychange', update)

    return () => page.removeEventListener('visibilitychange', update)
  }, [element, track])

  return !track || (onScreen && windowShown)
}

function prepareCanvas(container: HTMLDivElement, className: string, watch: boolean): HTMLCanvasElement {
  // Reuse the canvas across reconnects so its last picture stays up instead of flashing black.
  let canvas = container.querySelector('canvas')

  if (!canvas) {
    canvas = container.ownerDocument.createElement('canvas')
    canvas.width = 1920
    canvas.height = 1200
    container.replaceChildren(canvas)
  }

  canvas.className = className

  if (watch) {
    canvas.removeAttribute('tabindex')
    canvas.removeAttribute('role')
    canvas.removeAttribute('aria-label')
  } else {
    canvas.tabIndex = 0
    canvas.setAttribute('role', 'application')
    canvas.setAttribute('aria-label', 'Live computer screen')
  }

  return canvas
}

/**
 * What a screen's status means for its view. A grant the computer stopped honouring (`expired`) is
 * renewed once per `attempt`, and again only after the screen showed a picture: a fresh grant that
 * fails too is not a grant problem, so the view gives up rather than mint a pass per retry (the relay
 * caps outstanding passes and restarts when full, which drops every viewer).
 */
function nextStep(status: ScreenStatus, attempt: number, renewedFor: { current: null | number }) {
  if (status.kind === 'live') {
    renewedFor.current = null
  }

  if (status.kind !== 'expired') {
    return 'show'
  }

  if (renewedFor.current === attempt) {
    return 'give-up'
  }

  renewedFor.current = attempt

  return 'renew'
}

export function useLiveCanvas({
  attempt = 0,
  canvasClassName,
  computerId,
  link,
  maxFps,
  onView,
  onlyWhileSeen = false,
  watch
}: LiveCanvasOptions) {
  // State, not a ref: a dialog's content mounts after its first effects, so connect when it appears.
  const [container, setContainer] = useState<HTMLDivElement | null>(null)
  const [hasPicture, setHasPicture] = useState(false)
  const [renewals, setRenewals] = useState(0)
  // The `attempt` a fresh grant was fetched for, until the screen shows a picture (see nextStep).
  const renewedFor = useRef<null | number>(null)
  const seen = useSeen(container, onlyWhileSeen)

  // Keep the last picture across reconnects, but never show one computer's screen for another.
  useEffect(() => {
    container?.replaceChildren()
    setHasPicture(false)
  }, [computerId, container])

  useEffect(() => {
    if (!container || !link || !seen) {
      return
    }

    let cancelled = false
    let screen: null | RelayScreen = null
    onView({ kind: 'connecting' })
    const canvas = prepareCanvas(container, canvasClassName, watch)

    link
      .connect(computerId)
      .then(conn => {
        if (cancelled) {
          return
        }

        screen = new RelayScreen(
          canvas,
          conn,
          status => {
            if (status.kind === 'live') {
              setHasPicture(true)
            }

            const step = nextStep(status, attempt, renewedFor)

            if (step === 'give-up') {
              return onView({ detail: 'A fresh viewer pass did not bring the screen back.', kind: 'lost' })
            }

            if (step === 'renew') {
              void link.forget(computerId, conn.grant).then(() => !cancelled && setRenewals(n => n + 1))
            }

            onView(status)
          },
          { maxFps, onClipboardError: message => host.notify({ kind: 'error', message }), watch }
        )

        if (!watch) {
          canvas.focus()
        }
      })
      .catch(
        (error: unknown) =>
          !cancelled && onView({ detail: error instanceof Error ? error.message : String(error), kind: 'failed' })
      )

    return () => {
      cancelled = true
      screen?.dispose()
    }
  }, [attempt, canvasClassName, computerId, container, link, maxFps, onView, renewals, seen, watch])

  return { host: setContainer, waitingForFrame: Boolean(link && seen && !hasPicture) }
}
