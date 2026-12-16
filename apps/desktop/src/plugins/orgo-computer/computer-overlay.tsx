/**
 * Orgo Computer — the take-over overlay. Opened from the Overview preview, it lays the live screen
 * over most of the window without leaving the chat. It starts by watching; Take control hands mouse
 * and keyboard to the person, and I'm done hands the computer back and closes. While in control,
 * Escape goes to the computer, so the corner button is the way out.
 */

import { Button, Codicon, Dialog, DialogContent, DialogDescription, DialogTitle, Tip } from '@hermes/plugin-sdk'
import { useState } from 'react'

import { type Bridge, useLiveCanvas, type View } from './live-canvas'
import { ScreenLoader } from './screen-loader'
import type { ComputerTarget } from './target'

const OVERLAY_CANVAS =
  'block h-auto max-h-full w-auto max-w-full rounded-lg bg-[#000] outline-none select-none touch-none'

// Literal colours and a plain button: skins remap white and black, the portal shell paints dialog
// Buttons in the brand colour, and a screen viewer stays dark with a white pill.
const PILL_BUTTON =
  'h-7 cursor-pointer rounded-full bg-[#f5f5f5] px-3 text-xs font-medium text-[#111] transition-colors hover:bg-[#e0e0e0] focus-visible:outline-2 focus-visible:outline-[#f5f5f5]/60'

function statusText(view: View, control: boolean): string {
  if (view.kind === 'live') {
    return `${view.width}×${view.height} · ${view.fps} fps · ${view.transport}`
  }

  if (view.kind === 'taken') {
    return 'Someone else took control'
  }

  if (view.kind === 'failed' || view.kind === 'lost' || view.kind === 'unsupported') {
    return "Can't reach the screen"
  }

  return control ? 'Taking control' : 'Connecting'
}

interface ComputerOverlayProps {
  link: Bridge
  onClose: () => void
  target: ComputerTarget
}

export function ComputerOverlay({ link, onClose, target }: ComputerOverlayProps) {
  const [control, setControl] = useState(false)
  // Bumped by Take control, so taking it back after someone else took it reconnects too.
  const [attempt, setAttempt] = useState(0)
  const [view, setView] = useState<View>({ kind: 'connecting' })
  const { host, waitingForFrame } = useLiveCanvas({
    attempt,
    canvasClassName: OVERLAY_CANVAS,
    computerId: target.computerId,
    link,
    onView: setView,
    watch: !control
  })
  const inControl = control && view.kind !== 'taken'

  const takeControl = () => {
    setControl(true)
    setAttempt(n => n + 1)
  }

  const done = () => {
    setControl(false)
    onClose()
  }

  return (
    <Dialog onOpenChange={open => !open && done()} open>
      <DialogContent
        bodyClassName="relative flex h-full flex-col p-0"
        className="h-[94vh] max-h-none w-[96vw] max-w-none overflow-hidden border border-[#ffffff1a] bg-[#0b0b0d] p-0 text-[#f5f5f5]"
        onEscapeKeyDown={event => inControl && event.preventDefault()}
        onOpenAutoFocus={event => event.preventDefault()}
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">{target.name}</DialogTitle>
        <DialogDescription className="sr-only">The computer's live screen. Take control to use it.</DialogDescription>
        <div className="flex h-10 shrink-0 items-center gap-2 px-4 text-xs">
          <span className="font-medium">{target.name}</span>
          <span className="truncate text-[#a0a0a0]">{statusText(view, control)}</span>
          <span className="flex-1" />
          <Tip label="Hand back and close">
            <Button aria-label="Hand back and close" onClick={done} size="icon-xs" variant="ghost">
              <Codicon name="screen-normal" size="0.875rem" />
            </Button>
          </Tip>
        </div>
        <div className="relative min-h-0 flex-1 px-4 pb-16">
          <div className="relative h-full">
            <div className="flex h-full w-full items-center justify-center" ref={host} />
            {waitingForFrame && (view.kind === 'connecting' || view.kind === 'expired') && <ScreenLoader />}
          </div>
        </div>
        <div className="absolute bottom-5 left-1/2 flex -translate-x-1/2 items-center gap-2.5 rounded-full border border-[#ffffff26] bg-[#000000cc] py-1 pr-1 pl-3.5 text-sm backdrop-blur">
          <Codicon name={inControl ? 'record' : 'eye'} size="0.875rem" />
          <span>{inControl ? "You're in control" : 'Watching'}</span>
          <button className={PILL_BUTTON} onClick={inControl ? done : takeControl} type="button">
            {inControl ? "I'm done" : 'Take control'}
          </button>
        </div>
      </DialogContent>
    </Dialog>
  )
}
