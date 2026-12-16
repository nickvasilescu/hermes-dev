/**
 * Orgo Computer — the Computer page: the computer's live screen, drawn by Hermes itself. The
 * computer streams H.264 through screen-relay (direct WebRTC first, the relay's WebSocket second);
 * this page decodes it with WebCodecs onto a canvas and sends mouse and keys back (relay-screen.ts).
 * The app process mints the viewer grant from the person's Orgo sign-in (electron/orgo-stream.ts),
 * so nothing has to run on this Mac. Sound comes from Orgo's audio socket (computer-audio.ts).
 *
 * A browser host has no app process to mint grants, so it offers to open the computer on Orgo.
 */

import { Button, Codicon, EmptyState, Input, openExternalLink, Tip, useValue } from '@hermes/plugin-sdk'
import { type FormEvent, useEffect, useState } from 'react'

import { type AudioState, startComputerAudio } from './computer-audio'
import { type Bridge, orgoBridge, useLiveCanvas, type View } from './live-canvas'
import { ScreenLoader } from './screen-loader'
import { $computerTarget, type ComputerTarget, normalizeName, orgoUrl, parseComputerId } from './target'

const SOUND_KEY = 'orgo-computer.sound'
const PAGE_CANVAS = 'block h-auto max-h-full w-auto max-w-full touch-none bg-black outline-none select-none'

function statusLabel(view: View): string {
  switch (view.kind) {
    case 'live':
      return `${view.width}×${view.height} · ${view.fps} fps · ${view.transport === 'direct' ? 'direct' : 'relay'}${view.control ? '' : ' · watching'}`
    case 'connecting':
      return 'Connecting'
    case 'taken':
      return 'Someone else has control · watching'
    default:
      return ''
  }
}

const PROBLEM: Partial<Record<View['kind'], { description: string; title: string }>> = {
  expired: { description: 'The viewer pass ran out.', title: 'Reconnecting' },
  lost: { description: 'The stream stopped answering.', title: 'Lost the screen' },
  unsupported: {
    description: 'This window cannot decode H.264 video (WebCodecs).',
    title: "Can't show the screen here"
  }
}

function ToolbarButton({ icon, label, onClick }: { icon: string; label: string; onClick: () => void }) {
  return (
    <Tip label={label}>
      <Button aria-label={label} onClick={onClick} size="icon-xs" variant="ghost">
        <Codicon name={icon} size="0.8125rem" />
      </Button>
    </Tip>
  )
}

function TargetForm({ onDone, target }: { onDone: () => void; target: ComputerTarget }) {
  const [computer, setComputer] = useState(orgoUrl(target))
  const [name, setName] = useState(target.name)
  const [error, setError] = useState<null | string>(null)

  const submit = (event: FormEvent) => {
    event.preventDefault()
    const computerId = parseComputerId(computer)

    if (!computerId) {
      setError("Paste the computer's link from orgo.ai (orgo.ai/computers/…) or its id.")

      return
    }

    $computerTarget.set({ computerId, name: normalizeName(name, computerId) })
    onDone()
  }

  return (
    <form className="flex flex-col gap-2 border-b border-(--ui-stroke-tertiary) px-3 py-2.5" onSubmit={submit}>
      <label className="flex flex-col gap-1 text-xs text-(--ui-text-secondary)">
        Orgo computer link or id
        <Input onChange={event => setComputer(event.target.value)} spellCheck={false} value={computer} />
      </label>
      <label className="flex flex-col gap-1 text-xs text-(--ui-text-secondary)">
        Name
        <Input onChange={event => setName(event.target.value)} spellCheck={false} value={name} />
      </label>
      {error && <p className="text-xs text-destructive">{error}</p>}
      <div className="flex justify-end gap-1.5">
        <Button onClick={onDone} size="sm" type="button" variant="ghost">
          Cancel
        </Button>
        <Button size="sm" type="submit">
          Show computer
        </Button>
      </div>
    </form>
  )
}

function useSound(computerId: string, link: Bridge | undefined, on: boolean) {
  const [state, setState] = useState<AudioState>('off')

  useEffect(() => {
    if (!on || !link) {
      return
    }

    return startComputerAudio(async () => (await link.connect(computerId)).audioUrl, setState)
  }, [computerId, link, on])

  return on ? state : 'off'
}

function LiveScreen({
  attempt,
  link,
  onRetry,
  onView,
  target,
  view
}: {
  attempt: number
  link: Bridge
  onRetry: () => void
  onView: (view: View) => void
  target: ComputerTarget
  view: View
}) {
  const { host, waitingForFrame } = useLiveCanvas({
    attempt,
    canvasClassName: PAGE_CANVAS,
    computerId: target.computerId,
    link,
    onView,
    watch: false
  })
  const problem =
    view.kind === 'failed' ? { description: view.detail, title: "Can't open the screen" } : PROBLEM[view.kind]

  return (
    <>
      <div className="absolute inset-0 flex items-center justify-center bg-black" ref={host} />
      {waitingForFrame && view.kind === 'connecting' && <ScreenLoader />}
      {problem && (
        <EmptyState
          action={
            <Button onClick={onRetry} size="sm" variant="secondary">
              Try again
            </Button>
          }
          className="absolute inset-0 bg-(--ui-bg-chrome) px-6"
          description={problem.description}
          title={problem.title}
        />
      )}
    </>
  )
}

export function ComputerPane({
  selected,
  onBack,
  onVnc
}: {
  selected?: ComputerTarget
  onBack?: () => void
  onVnc?: () => void
}) {
  const saved = useValue($computerTarget)
  const target = selected ?? saved
  const link = orgoBridge()
  const [editing, setEditing] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [view, setView] = useState<View>({ kind: 'connecting' })
  const [soundOn, setSoundOn] = useState(() => localStorage.getItem(SOUND_KEY) !== 'off')
  const sound = useSound(target.computerId, link, soundOn)
  const url = orgoUrl(target)

  const toggleSound = () => {
    localStorage.setItem(SOUND_KEY, soundOn ? 'off' : 'on')
    setSoundOn(!soundOn)
  }

  return (
    <div className="flex h-full min-h-0 flex-col" data-orgo-computer="">
      <div className="flex h-8 shrink-0 items-center gap-2 border-b border-(--ui-stroke-tertiary) pr-1.5 pl-3 text-xs">
        {onBack && <ToolbarButton icon="arrow-left" label="All computers" onClick={onBack} />}
        <span className="truncate font-medium text-(--ui-text-primary)">{target.name}</span>
        <span className="truncate text-(--ui-text-tertiary)" data-view={view.kind}>
          {statusLabel(view)}
        </span>
        <span className="flex-1" />
        {view.kind === 'failed' && onVnc && (
          <Button onClick={onVnc} size="xs" variant="secondary">
            Use Orgo VNC
          </Button>
        )}
        {view.kind === 'taken' || (view.kind === 'live' && !view.control) ? (
          <Button onClick={() => setAttempt(n => n + 1)} size="xs" variant="ghost">
            Take control
          </Button>
        ) : null}
        {link && (
          <ToolbarButton
            icon={sound === 'playing' ? 'unmute' : 'mute'}
            label={soundOn ? (sound === 'unavailable' ? 'Sound unavailable, retrying' : 'Mute') : 'Unmute'}
            onClick={toggleSound}
          />
        )}
        {link && <ToolbarButton icon="refresh" label="Reconnect" onClick={() => setAttempt(n => n + 1)} />}
        {!selected && <ToolbarButton icon="edit" label="Change computer" onClick={() => setEditing(open => !open)} />}
        <ToolbarButton icon="link-external" label="Open in Orgo" onClick={() => openExternalLink(url)} />
      </div>
      {editing && <TargetForm onDone={() => setEditing(false)} target={target} />}
      <div className="relative min-h-0 flex-1">
        {link ? (
          <LiveScreen
            attempt={attempt}
            link={link}
            onRetry={() => setAttempt(n => n + 1)}
            onView={setView}
            target={target}
            view={view}
          />
        ) : (
          <EmptyState
            action={
              <Button onClick={() => openExternalLink(url)} size="sm" variant="secondary">
                Open in Orgo
              </Button>
            }
            className="absolute inset-0 bg-(--ui-bg-chrome) px-6"
            description="The live screen needs the desktop app. Orgo's web app shows it too."
            title="Open the computer on Orgo"
          />
        )}
      </div>
    </div>
  )
}
