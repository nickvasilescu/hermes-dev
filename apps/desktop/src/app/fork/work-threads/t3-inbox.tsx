import { type CanonicalRpcMethods, randomUuid } from '@hermes/shared'
import { useStore } from '@nanostores/react'
import { useQuery } from '@tanstack/react-query'
import { atom } from 'nanostores'
import { type ReactNode, useEffect, useRef, useState } from 'react'

import { isT3ProtocolCompatible, t3ProgressPreview, t3ThreadStatus, t3TurnDiffSections } from '@/app/fork/t3-client'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog'
import { queryClient } from '@/lib/query-client'
import { $lastRoster } from '@/plugins/hermes-bots/data'
import { requestGatewayForAgent } from '@/store/gateway'

import { Computer } from './computer'
import { useT3Copy } from './t3-copy'
import { T3Review } from './t3-review'

type Wire = CanonicalRpcMethods['session.t3']
type Input = Omit<Wire['params'], 'session_id' | 'profile'>
type Result = Wire['result']
type Card = NonNullable<Result['thread']>
interface Parent {
  connectionId: string
  id: string
}
interface Owner extends Parent {
  profile: string
}
interface Props extends Owner {
  empty?: ReactNode
}
export const $t3Owner = atom<Parent | null>(null)

async function call(owner: Owner, input: Input, signal: AbortSignal) {
  const result = await requestGatewayForAgent<Result>(
    owner.connectionId,
    owner.profile,
    'session.t3',
    {
      ...input,
      profile: owner.profile,
      session_id: owner.id
    } satisfies Wire['params'],
    25_000,
    signal
  )
  if (
    !isT3ProtocolCompatible(result.protocol) ||
    !result.environment ||
    (input.environment && input.environment !== result.environment) ||
    (input.action === 'open' && result.thread?.thread_id !== input.thread_id)
  ) {
    throw new Error('T3 scope mismatch')
  }
  return result
}

function useSnapshot(owner: Owner, input: Input) {
  return useQuery(
    {
      queryKey: ['t3-inbox', owner.connectionId, owner.profile, owner.id, input],
      queryFn: ({ signal }) => call(owner, input, signal),
      gcTime: 0,
      retry: false,
      refetchInterval: query => (query.state.error ? 20_000 : input.action === 'open' ? 1500 : 5000)
    },
    queryClient
  )
}

function badge(card: Card) {
  return t3ThreadStatus({
    latestRunId: card.run_id,
    status: card.run_status,
    hasPendingApprovals: card.has_pending_approval,
    hasPendingUserInput: card.has_pending_input
  })
}

function status(copy: ReturnType<typeof useT3Copy>, card: Card) {
  const hint = badge(card)
  if (hint === 'unsupported' || card.state === 'review') {
    return copy.review
  }
  if (hint === 'approval' || hint === 'input') {
    return hint === 'input' ? `${copy.blocked} · ${copy.answer}` : copy.blocked
  }
  const labels: Record<string, string> = {
    interrupted: copy.interrupted,
    completed: copy.completed,
    failed: copy.failed,
    held: `${copy.interrupted} · ${copy.queued} (${card.queued})`,
    queued: copy.queued
  }
  return labels[card.state] ?? (hint === 'working' || hint === 'preparing' ? copy.running : copy.review)
}

function filed(card: Card) {
  return card.settled || Date.parse(card.snoozed) > Date.now()
}

export function T3Section({ empty }: { empty: ReactNode }) {
  const parent = useStore($t3Owner)
  const roster = useStore($lastRoster)
  if (!parent?.connectionId || !parent.id) {
    return empty
  }
  // WorkThreadSync publishes the native connection and canonical tip, not a profile.
  // A bare session id cannot disambiguate two homes behind one gateway.
  const profiles = new Set<string>()
  for (const bot of roster) {
    const chat = bot.canonical_session
    const profile = bot.route?.targetProfile || bot.targetProfile || bot.name
    const connectionId = bot.route?.connectionId || bot.connectionId || (bot.remoteSource ? null : 'local')
    if (
      (chat?.resolved_id || chat?.id) === parent.id &&
      connectionId === parent.connectionId &&
      !bot.sourceMissing &&
      !bot.ghost &&
      !bot.retained &&
      !bot.unserved &&
      profile?.trim()
    ) {
      profiles.add(profile)
    }
  }
  const [profile] = profiles
  return profiles.size === 1 ? <T3Inbox {...parent} empty={empty} profile={profile} /> : empty
}

export function T3Inbox(props: Props) {
  return <Inbox {...props} key={JSON.stringify([props.connectionId, props.profile, props.id])} />
}

function Inbox({ empty, ...owner }: Props) {
  const copy = useT3Copy()
  const list = useSnapshot(owner, { action: 'list' })
  if (list.isError || !list.data) {
    return list.isError ? (
      <p className="text-xs" role="status">
        {copy.offline}
      </p>
    ) : null
  }
  return <ScopedInbox data={list.data} empty={empty} key={list.data.environment} owner={owner} refresh={list.refetch} />
}

function ScopedInbox({
  data,
  empty,
  owner,
  refresh
}: {
  data: Result
  empty?: ReactNode
  owner: Owner
  refresh: () => void
}) {
  const copy = useT3Copy()
  const [selected, setSelected] = useState<string | null>(null)
  const cards = data.threads ?? []
  const active = cards
    .filter(c => !filed(c))
    .sort((a, b) => Number(b.state === 'blocked') - Number(a.state === 'blocked'))
  const other = cards.filter(filed)
  const row = (c: Card) => (
    <Button
      className="h-auto w-full min-w-0 justify-start gap-2 py-2 text-left"
      key={c.thread_id}
      onClick={() => setSelected(c.thread_id)}
      variant="ghost"
    >
      <span className="min-w-0 grow">
        <span className="block truncate text-sm text-(--ui-text-primary)">
          {c.parent && '↳ '}
          {c.title}
        </span>
        <span className="block truncate text-xs">
          {c.provider} · {c.model} {c.effort}
        </span>
      </span>
      <span className={c.state === 'blocked' ? 'font-semibold text-(--ui-text-primary)' : ''}>{status(copy, c)}</span>
    </Button>
  )
  return (
    <>
      <div className="flex min-w-0 flex-col gap-1 px-1">
        <Button className="justify-start" onClick={() => setSelected('')} size="sm" variant="ghost">
          + {copy.create} · T3
        </Button>
        {data.incomplete && (
          <p className="text-xs" role="status">
            {copy.offline}
          </p>
        )}
        {active.map(row)}
        {other.length > 0 && (
          <details>
            <summary className="cursor-pointer px-2 text-xs">
              {copy.filed} · {other.length}
            </summary>
            {other.map(row)}
          </details>
        )}
      </div>
      {!data.incomplete && !active.length && empty}
      {selected !== null && (
        <Dialog
          onOpenChange={open => {
            if (!open) {
              setSelected(null)
            }
          }}
          open
        >
          <DialogContent className="flex max-h-[85vh] flex-col gap-3 overflow-hidden sm:max-w-3xl">
            <Detail
              done={id => {
                setSelected(id)
                refresh()
              }}
              environment={data.environment}
              id={selected}
              key={selected}
              owner={owner}
            />
          </DialogContent>
        </Dialog>
      )}
    </>
  )
}

interface DetailProps {
  owner: Owner
  environment: string
  id: string
  done: (id: string | null) => void
}

function Detail(props: DetailProps) {
  const copy = useT3Copy()
  const { owner, id, environment } = props
  const snapshot = useSnapshot(
    owner,
    id ? { action: 'open', thread_id: id, environment } : { action: 'catalog', environment }
  )
  if (snapshot.isError || !snapshot.data) {
    return (
      <>
        <DialogTitle>T3</DialogTitle>
        {snapshot.isError && <p role="alert">{copy.offline}</p>}
      </>
    )
  }
  return <Run {...props} key={snapshot.data.thread?.run_id} refetch={snapshot.refetch} view={snapshot.data} />
}

function Run({
  owner,
  id,
  environment,
  done,
  view,
  refetch
}: DetailProps & { view: Result; refetch: () => Promise<unknown> }) {
  const copy = useT3Copy()
  const thread = view.thread
  const [feedback, setFeedback] = useState('')
  const [diff, setDiff] = useState<ReturnType<typeof t3TurnDiffSections> | null>(null)
  const [pending, setPending] = useState(false)
  const inflight = useRef<AbortController | null>(null)
  const retry = useRef({ body: '', key: '' })
  useEffect(() => () => inflight.current?.abort(), [])
  async function send(input: Input) {
    if (inflight.current) {
      return false
    }
    const controller = new AbortController()
    inflight.current = controller
    const target = thread ? { thread_id: id, run_id: thread.run_id } : {}
    const body = JSON.stringify({ ...target, ...input })
    if (retry.current.body !== body) {
      retry.current = { body, key: randomUuid() }
    }
    setPending(true)
    setFeedback('')
    try {
      const result = await call(
        owner,
        { ...target, ...input, environment, command_id: retry.current.key },
        controller.signal
      )
      if (controller.signal.aborted) {
        return false
      }
      retry.current.body = ''
      if (input.action === 'start' && result.thread_id) {
        done(result.thread_id)
      } else if (['settle', 'unsettle', 'snooze', 'unsnooze'].includes(input.action)) {
        done(null)
      } else if (input.action === 'diff') {
        if (typeof result.diff !== 'string') {
          throw new Error('Missing checkpoint')
        }
        setDiff(
          t3TurnDiffSections(
            { diff: result.diff, repositories: result.repositories ?? [] },
            thread?.project ?? copy.worktree
          )
        )
      } else {
        setFeedback(copy.accepted)
        await refetch()
      }
      return true
    } catch {
      if (!controller.signal.aborted) {
        setFeedback(copy.check)
      }
      return false
    } finally {
      inflight.current = null
      if (!controller.signal.aborted) {
        setPending(false)
      }
    }
  }
  return (
    <>
      <DialogTitle className="truncate pr-8">{thread?.title ?? copy.create} · T3</DialogTitle>
      {!id && <Launch data={view} pending={pending} send={send} />}
      {thread && <Thread diff={diff} owner={owner} pending={pending} send={send} thread={thread} />}
      {feedback && (
        <p className="text-xs" role="status">
          {feedback}
        </p>
      )}
    </>
  )
}

function Thread({
  owner,
  thread,
  pending,
  send,
  diff
}: Controls & { owner: Owner; thread: Card; diff: ReturnType<typeof t3TurnDiffSections> | null }) {
  const copy = useT3Copy()
  const supported = badge(thread) !== 'unsupported'
  const preview = thread.items.findLast(item => item.run_id === thread.run_id && item.kind === 'assistant_message')
  return (
    <>
      <div className="truncate text-xs" title={thread.workspace}>
        {thread.provider} · {thread.model} {thread.effort} · {status(copy, thread)} · {thread.workspace}
      </div>
      {preview && thread.state === 'running' && (
        <p className="truncate text-xs" role="status">
          {t3ProgressPreview(preview.text)}
        </p>
      )}
      <div className="flex flex-wrap gap-1">
        <Button disabled={pending} onClick={() => void send({ action: 'diff' })} variant="outline">
          {copy.diff}
        </Button>
        <Button
          disabled={
            pending ||
            (!thread.settled && (thread.queued > 0 || !['completed', 'failed', 'interrupted'].includes(thread.state)))
          }
          onClick={() => void send({ action: thread.settled ? 'unsettle' : 'settle' })}
          variant="ghost"
        >
          {thread.settled ? copy.unsettle : copy.settle}
        </Button>
        <Button
          disabled={pending}
          onClick={() => void send({ action: thread.snoozed ? 'unsnooze' : 'snooze' })}
          variant="ghost"
        >
          {thread.snoozed ? copy.unsnooze : copy.snooze}
        </Button>
        {['starting', 'preparing', 'running', 'blocked', 'review'].includes(thread.state) && (
          <Button disabled={pending} onClick={() => void send({ action: 'stop' })} variant="destructiveOutline">
            {copy.stop}
          </Button>
        )}
      </div>
      <div className="min-h-24 flex-1 space-y-3 overflow-auto text-sm">
        {supported &&
          thread.requests.map(request =>
            request.kind === 'computer' ? (
              <Computer
                key={request.id}
                owner={owner}
                thread={{
                  thread_id: thread.thread_id,
                  run_id: thread.run_id,
                  request_id: request.id,
                  binding: request.binding ?? ''
                }}
              />
            ) : (
              <Request key={request.id} pending={pending} request={request} send={send} />
            )
          )}
        {diff !== null && <T3Review sections={diff} />}
        {thread.items.map(item => (
          <div className="whitespace-pre-wrap wrap-anywhere" key={item.id}>
            <div className="text-xs text-(--ui-text-secondary)">
              {item.kind} · {item.status}
            </div>
            {item.text}
          </div>
        ))}
      </div>
      {supported && thread.continuable && !thread.requests.length && (
        <Composer pending={pending} send={send} thread={thread} />
      )}
      {supported && thread.state === 'held' && thread.resumable && (
        <Button disabled={pending} onClick={() => void send({ action: 'resume' })}>
          {copy.resume} · {copy.queue} ({thread.queued})
        </Button>
      )}
    </>
  )
}

interface Controls {
  pending: boolean
  send: (input: Input) => Promise<boolean>
}
const field = 'rounded border border-(--ui-border) bg-transparent p-2 text-sm'

function Launch({ data, pending, send }: Controls & { data: Result }) {
  const copy = useT3Copy()
  const [title, setTitle] = useState('')
  const [task, setTask] = useState('')
  const [project, setProject] = useState('')
  const choices = data.choices ?? []
  const projects = data.projects ?? []
  const [provider, setProvider] = useState(() => {
    const defaults = choices.filter(
      c =>
        c.driver === 'antigravity' &&
        c.provider === 'antigravity' &&
        c.model === 'gemini-4-neon' &&
        c.effort === 'xhigh'
    )
    return defaults.length === 1 ? JSON.stringify(defaults[0]) : ''
  })
  const choice = choices.find(c => JSON.stringify(c) === provider)
  const target = projects.find(p => p.id === project)
  if (!choices.length || !projects.length) {
    return <p>{copy.offline}</p>
  }
  return (
    <>
      <input
        className={field}
        maxLength={110}
        onChange={e => setTitle(e.target.value)}
        placeholder={copy.title}
        value={title}
      />
      <select aria-label={copy.worktree} className={field} onChange={e => setProject(e.target.value)} value={project}>
        <option value="">{copy.worktree}</option>
        {projects.map(p => (
          <option key={p.id} value={p.id}>
            {p.title} · {p.id}
          </option>
        ))}
      </select>
      <select aria-label={copy.select} className={field} onChange={e => setProvider(e.target.value)} value={choice ? provider : ''}>
        <option value="">{copy.select}</option>
        {choices.map(c => (
          <option key={JSON.stringify(c)} value={JSON.stringify(c)}>
            {c.provider} · {c.model} · {c.effort}
          </option>
        ))}
      </select>
      <textarea
        className={field}
        onChange={e => setTask(e.target.value)}
        placeholder={copy.task}
        rows={5}
        value={task}
      />
      <Button
        disabled={pending || !target || !choice || !title.trim() || !task.trim()}
        onClick={() =>
          choice &&
          void send({
            action: 'start',
            task,
            title,
            project,
            workspace: 'worktree',
            provider: choice.provider,
            model: choice.model,
            effort: choice.effort
          })
        }
      >
        {copy.start}
      </Button>
    </>
  )
}

function Composer({ thread, pending, send }: Controls & { thread: Card }) {
  const copy = useT3Copy()
  const [task, setTask] = useState('')
  const submit = async (action: 'resume' | 'queue' | 'steer') => {
    if (await send({ action, task })) {
      setTask('')
    }
  }
  return (
    <div className="flex items-center gap-2">
      <textarea
        className={`${field} grow`}
        disabled={pending}
        onChange={e => setTask(e.target.value)}
        placeholder={copy.task}
        value={task}
      />
      {thread.steerable && thread.state === 'running' && (
        <Button disabled={pending || !task.trim()} onClick={() => void submit('steer')} variant="outline">
          {copy.steer}
        </Button>
      )}
      <Button disabled={pending || !task.trim()} onClick={() => void submit(thread.resumable ? 'resume' : 'queue')}>
        {thread.resumable ? copy.resume : copy.queue}
        {thread.queued > 0 && ` (${thread.queued})`}
      </Button>
    </div>
  )
}

function Request({ request, pending, send }: Controls & { request: Card['requests'][number] }) {
  const copy = useT3Copy()
  const [answers, setAnswers] = useState<Record<string, string>>(() => Object.create(null))
  const request_id = request.id
  if (request.kind === 'approval') {
    return (
      <div className="space-y-2">
        <pre className="whitespace-pre-wrap wrap-anywhere">{request.prompt}</pre>
        <Button disabled={pending} onClick={() => void send({ action: 'deny', request_id })} variant="outline">
          {copy.deny}
        </Button>
        <Button disabled={pending} onClick={() => void send({ action: 'approve', request_id })}>
          {copy.approve}
        </Button>
      </div>
    )
  }
  if (request.kind !== 'question' || !request.questions.length) {
    return <p>{copy.review}</p>
  }
  return (
    <div className="space-y-2">
      {request.questions.map(q => (
        <label className="block" key={q.id}>
          {q.text}
          {q.custom ? (
            <input className={field} onChange={e => setAnswers({ ...answers, [q.id]: e.target.value })} />
          ) : (
            <select className={field} onChange={e => setAnswers({ ...answers, [q.id]: e.target.value })}>
              <option value="" />
              {q.options.map(o => (
                <option key={o}>{o}</option>
              ))}
            </select>
          )}
        </label>
      ))}
      <Button
        disabled={pending || request.questions.some(q => !Object.hasOwn(answers, q.id) || !answers[q.id].trim())}
        onClick={() => void send({ action: 'answer', request_id, answers })}
      >
        {copy.answer}
      </Button>
    </div>
  )
}
