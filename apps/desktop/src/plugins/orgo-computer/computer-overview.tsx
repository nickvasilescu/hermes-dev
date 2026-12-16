/**
 * Orgo Computer — the shared computer as a section of the right-hand Overview pane: a small live,
 * watch-only view of its screen under the agent's status. Watching never takes control. A press on
 * the picture lays the screen over the window to take control right there (computer-overlay.tsx);
 * the heading opens the full Computer page.
 */

import { host, type OverviewSectionProps, useValue } from '@hermes/plugin-sdk'
import { useCallback, useState } from 'react'

import { ComputerOverlay } from './computer-overlay'
import { orgoBridge, useLiveCanvas, type View } from './live-canvas'
import { ScreenLoader } from './screen-loader'
import { $computerTarget } from './target'

export const COMPUTER_PATH = '/computer'

const PREVIEW_CANVAS = 'block h-full w-full object-cover'
// A thumbnail: lively enough to follow along, without painting every frame of a full-size stream.
const PREVIEW_FPS = 10

type Tone = 'connecting' | 'live' | 'off'

function toneOf(view: View): Tone {
  if (view.kind === 'live') {
    return 'live'
  }

  return view.kind === 'connecting' || view.kind === 'expired' ? 'connecting' : 'off'
}

const CAPTION: Record<Tone, string> = { connecting: 'Connecting', live: 'Live', off: "Can't reach the screen" }

/** Mounted by `overview.section` for every agent: the computer is shared by all of them. */
export function ComputerOverviewSection(_props: OverviewSectionProps) {
  const target = useValue($computerTarget)
  const link = orgoBridge()
  const [tone, setTone] = useState<Tone>('connecting')
  const [overlay, setOverlay] = useState(false)
  // Stable, so the live canvas connects once rather than on every render.
  const onView = useCallback((view: View) => setTone(toneOf(view)), [])
  // The preview stands down while the overlay shows the same screen.
  const { host: screenHost, waitingForFrame } = useLiveCanvas({
    canvasClassName: PREVIEW_CANVAS,
    computerId: target.computerId,
    link: overlay ? undefined : link,
    maxFps: PREVIEW_FPS,
    onView,
    onlyWhileSeen: true,
    watch: true
  })

  if (!link) {
    return null
  }

  return (
    <section className="portal-overview-section" data-section="computer">
      <h3 className="portal-overview-section-label">
        <button className="portal-overview-heading-link" onClick={() => host.navigate(COMPUTER_PATH)} type="button">
          Computer
          <span aria-hidden className="portal-overview-chevron">
            ›
          </span>
        </button>
      </h3>
      <div className="portal-overview-screen">
        <button
          aria-label={`Show ${target.name}: ${CAPTION[tone]}`}
          className="portal-overview-screen-preview"
          onClick={() => setOverlay(true)}
          type="button"
        >
          <div className="h-full w-full bg-black" ref={screenHost} />
          {waitingForFrame && tone === 'connecting' && <ScreenLoader compact />}
        </button>
        <p className="portal-overview-screen-caption">
          <span aria-hidden className="portal-overview-screen-dot" data-status={tone === 'live' ? 'live' : 'idle'} />
          <span>
            {target.name} · {CAPTION[tone]}
          </span>
        </p>
      </div>
      {overlay && <ComputerOverlay link={link} onClose={() => setOverlay(false)} target={target} />}
    </section>
  )
}
