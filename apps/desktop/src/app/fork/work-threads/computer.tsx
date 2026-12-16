import type { CanonicalRpcMethods } from '@hermes/shared'
import { useEffect, useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { RelayScreen } from '@/plugins/orgo-computer/relay-screen'
import { requestGatewayForAgent } from '@/store/gateway'

type Wire = CanonicalRpcMethods['session.computer']
type Card = NonNullable<Wire['result']['card']>
interface Props {
  owner: { id: string; connectionId: string; profile?: string }
  thread?: { thread_id: string; run_id: string; request_id: string; binding: string }
}
function call({ owner, thread }: Props, action: Wire['params']['action'], id: string, signal: AbortSignal) {
  const profile = owner.profile ?? 'default'
  return requestGatewayForAgent<Wire['result']>(
    owner.connectionId,
    profile,
    'session.computer',
    {
      profile,
      session_id: owner.id,
      ...thread,
      action,
      id
    } satisfies Wire['params'],
    12000,
    signal
  )
}

export function Computer(props: Props) {
  return <Bound {...props} key={JSON.stringify([props.owner, props.thread])} />
}

function Bound(props: Props) {
  const [card, setCard] = useState<Card | null>(null)
  const [lost, setLost] = useState(false)
  const [target] = useState(props)
  const version = useRef(0)
  useEffect(() => {
    const controller = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    async function read() {
      const before = version.current
      try {
        const reply = await call(target, 'view', '', controller.signal)
        if (!controller.signal.aborted && version.current === before) {
          setCard(reply.card ?? null)
          setLost(false)
        }
      } catch {
        if (!controller.signal.aborted && version.current === before) {
          setLost(true)
        }
      }
      if (!controller.signal.aborted) {
        timer = setTimeout(() => void read(), 2500)
      }
    }
    void read()
    return () => {
      controller.abort()
      clearTimeout(timer)
    }
  }, [target])
  if (!card || lost) {
    return lost && (target.thread || card) ? <p role="alert">Computer unavailable. Control not confirmed.</p> : null
  }
  if (['done', 'skipped', 'interrupted'].includes(card.status)) {
    return (
      <p className="px-3 py-1 text-xs text-(--ui-text-secondary)" role="status">
        Computer ·{' '}
        <span>
          {card.status === 'done'
            ? 'Control returned'
            : card.status === 'skipped'
              ? 'Skipped'
              : 'Interrupted · Not resumed'}
        </span>
      </p>
    )
  }
  return (
    <Choice
      card={card}
      key={card.id}
      target={target}
      update={next => {
        version.current++
        setCard(next)
      }}
    />
  )
}

interface ChoiceProps {
  card: Card
  target: Props
  update: (next: Card) => void
}
function useVisible(node: HTMLElement | null) {
  const [visible, setVisible] = useState(false)
  useEffect(() => {
    if (!node) {
      return
    }
    const page = node.ownerDocument
    let seen = typeof IntersectionObserver === 'undefined'
    const check = () => setVisible(seen && page.visibilityState !== 'hidden')
    const observer = seen
      ? null
      : new IntersectionObserver(([entry]) => {
          seen = Boolean(entry?.isIntersecting && entry.intersectionRect.width && entry.intersectionRect.height)
          check()
        })
    observer?.observe(node)
    check()
    page.addEventListener('visibilitychange', check)
    return () => {
      observer?.disconnect()
      page.removeEventListener('visibilitychange', check)
    }
  }, [node])
  return visible
}

function useChoice({ card, target, update }: ChoiceProps) {
  const [node, setNode] = useState<HTMLElement | null>(null)
  const visible = useVisible(node)
  const [busy, setBusy] = useState(false)
  const [error, fail] = useState(false)
  const [live, setLive] = useState<'watch' | 'take' | null>(null)
  const screen = useRef<RelayScreen | null>(null)
  const canvas = useRef<HTMLCanvasElement | null>(null)
  const operation = useRef<AbortController | null>(null)
  const controlling = card.status === 'controlling'
  const pending = card.status === 'pending'
  const available = pending || (controlling && card.mine)
  const id = card.id
  function stop() {
    screen.current?.dispose()
    screen.current = null
    setLive(null)
  }
  function play(stream: NonNullable<Wire['result']['stream']>, watch: boolean) {
    if (!canvas.current) {
      return
    }
    screen.current = new RelayScreen(
      canvas.current,
      { ...stream, choiceOnly: true },
      state => {
        if (state.kind === 'live') {
          setLive(state.control ? 'take' : 'watch')
        } else if (state.kind !== 'connecting') {
          fail(true)
          setLive(null)
        }
      },
      { watch, maxFps: watch ? 10 : undefined }
    )
    if (!watch) {
      canvas.current.focus()
    }
  }
  useEffect(() => {
    if (!visible || !pending) {
      return
    }
    const controller = new AbortController()
    let watcher: RelayScreen | null = null
    void call(target, 'watch', id, controller.signal)
      .then(result => {
        if (!controller.signal.aborted && result.stream) {
          fail(false)
          play(result.stream, true)
          watcher = screen.current
        }
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          fail(true)
        }
      })
    return () => {
      controller.abort()
      if (watcher && screen.current === watcher) {
        stop()
      }
    }
  }, [visible, pending, id, target])
  useEffect(
    () => () => {
      operation.current?.abort()
      screen.current?.dispose()
    },
    []
  )
  async function send(action: 'take' | 'done' | 'skip') {
    if (operation.current) {
      return
    }
    const controller = new AbortController()
    operation.current = controller
    setBusy(true)
    if (action === 'take') {
      stop()
    }
    try {
      const result = await call(target, action, id, controller.signal)
      if (controller.signal.aborted) {
        return
      }
      if (result.card?.id !== id) {
        throw new Error('Stale')
      }
      if (action === 'take' && result.stream) {
        play(result.stream, false)
      }
      update(result.card)
    } catch {
      stop()
      fail(true)
    } finally {
      operation.current = null
      setBusy(false)
    }
  }
  const ready = visible && !error && available && live === (pending ? 'watch' : 'take')
  return { ready, available, error, controlling, pending, setNode, canvas, busy, send }
}

function heading(error: boolean, ready: boolean, pending: boolean, available: boolean) {
  if (error) {
    return 'Disconnected'
  }
  if (!available) {
    return 'Control unavailable'
  }
  if (!ready) {
    return 'Connecting…'
  }
  return pending ? 'Action needed · Needs you' : "You're in control"
}

function Choice(props: ChoiceProps) {
  const { card } = props
  const [large, expand] = useState(false)
  const { ready, available, error, controlling, pending, setNode, canvas, busy, send } = useChoice(props)
  return (
    <section
      aria-label="Computer"
      className="my-2 w-full min-w-0 space-y-3 rounded-2xl border border-(--ui-stroke-secondary) bg-(--ui-bg-primary) p-3 text-sm text-(--ui-text-primary)"
      data-slot="computer-handoff"
      ref={setNode}
    >
      <header className="flex items-center gap-2">
        <strong>Computer</strong>
        <span className="grow text-xs text-(--ui-text-secondary)" role="status">
          {heading(error, ready, pending, available)}
        </span>
        {available && (
          <Button
            aria-expanded={large}
            aria-label={large ? 'Shrink computer' : 'Expand computer'}
            onClick={() => expand(!large)}
            variant="ghost"
          >
            {large ? 'Shrink' : 'Expand'}
          </Button>
        )}
      </header>
      {available ? (
        <>
          <p>{card.instruction}</p>
          <canvas
            aria-label="Live computer screen · pointer only"
            className="mx-auto block h-auto w-auto max-w-full rounded-xl"
            height={1200}
            ref={canvas}
            style={{ maxHeight: large ? '56vh' : '32vh' }}
            tabIndex={controlling ? 0 : -1}
            width={1920}
          />
          <p className="text-xs text-(--ui-text-secondary)">Pointer only · Never enter private information.</p>
        </>
      ) : (
        <p>
          {controlling
            ? 'Another viewer controls this computer.'
            : 'Isolation required. Do not enter credentials or private information.'}
        </p>
      )}
      {error && <p role="alert">Connection or control lost. Handback not confirmed.</p>}
      {(!controlling || card.mine) && (
        <footer className="flex flex-wrap items-center gap-2">
          <Button
            className="mr-auto rounded-full! px-4"
            disabled={busy}
            onClick={() => void send('skip')}
            variant="ghost"
          >
            Skip
          </Button>
          {available && (
            <Button
              className="rounded-full! px-4"
              disabled={!ready || busy || pending}
              onClick={() => void send('done')}
              variant={pending ? 'outline' : 'default'}
            >
              I'm done
            </Button>
          )}
          {pending && (
            <Button className="rounded-full! px-4" disabled={!ready || busy} onClick={() => void send('take')}>
              Take over
            </Button>
          )}
        </footer>
      )}
    </section>
  )
}
