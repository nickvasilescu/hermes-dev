import type { ThreadMessage } from '@assistant-ui/react'

import { setThemeCall } from '@/components/assistant-ui/theme-picker/args'
import { parseMaybeObject, toolCallFailed } from '@/components/assistant-ui/tool/fallback-model'
import type { ToolPart } from '@/components/assistant-ui/tool/fallback-model'
import { ranOnUserDevice } from '@/components/assistant-ui/tool/user-device-badge'
import { connectorCalls, mcpTargets, toolLabels } from '@/lib/connector-tools'
import { hasReadableReasoning, reasoningDisplayText } from '@/lib/reasoning-blocks'
import { isCardToolName, isFileEditTool, isSilentTool } from '@/lib/tool-render-class'
import type { TurnVisibility } from '@/store/turn-visibility'

import { deliveryTargetFromCommand } from './agent-delivery'
import { threadMessageIndex } from './thread-message-index'

interface Origin {
  id: string
  index: number
}

export type Activity = Origin &
  ({ kind: 'thought'; preview: string } | { kind: 'tool'; tool: ToolPart; pending: boolean })

export interface Step {
  entries: Activity[]
  index: number
}

export interface TurnLayout {
  // A number refers to an original assistant-ui part. No text or tool payload
  // is copied into the display model, even across sealed interim messages.
  parts: Map<string, (number | Step)[]>
  live?: Step
  replying: boolean
  prose: Map<string, Set<number>>
  commentary: Set<string>
  answering: Set<string>
  hasActivity: boolean
  hiddenDevice: boolean
  interrupted: boolean
  duration?: number
}

export interface ActivityOptions {
  active: boolean
  expanded?: boolean
  reasoning: boolean
  tools: boolean
  visibility: TurnVisibility
}

/** Only a prefix is needed. Never lex a growing trace for each token. */
export function thoughtPreview(source: string): string {
  const prefix = source.slice(0, 1024)

  if (!hasReadableReasoning(prefix)) {
    return ''
  }

  const plain = reasoningDisplayText(prefix)
  const heading = /^\*\*([^*\n]+)\*\*[ \t]*(?:\r?\n|$)/.exec(plain)
  const line = (heading?.[1] ?? plain)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^(?:#+|>|[-*] )\s*/gm, '')
    .replace(/\*+|`+|~~/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  const end = /[.?!](?=\s|$)|[。！？]/.exec(line)

  return (heading || !end ? line : line.slice(0, end.index + 1)).slice(0, 320)
}

type Tool = Extract<Extract<ThreadMessage, { role: 'assistant' }>['content'][number], { type: 'tool-call' }> & {
  completedAt?: number
  interrupted?: boolean
}

function keepSeparate(tool: Tool): boolean {
  const exit = parseMaybeObject(tool.result).exit_code

  if (toolCallFailed(tool) || tool.isError || tool.interrupted || (typeof exit === 'number' && exit !== 0)) {
    return true
  }

  return Boolean(
    dedicatedSurface(tool) ||
    tool.toolName === 'delegate_task' ||
    connectorCalls(tool.toolName, tool.args).length ||
    mcpTargets(tool.toolName, tool.args).length ||
    toolLabels(tool.args).length
  )
}

// Keep interactive controls and deliverables out of the log. Delegation
// progress, including failed dispatches, is work in quiet modes.
function dedicatedSurface({ args, toolName }: Tool): boolean {
  return Boolean(
    (isCardToolName(toolName) && toolName !== 'delegate_task') ||
    setThemeCall(toolName, args) ||
    (toolName === 'terminal' && typeof args.command === 'string' && deliveryTargetFromCommand(args.command))
  )
}

type Part = Extract<ThreadMessage, { role: 'assistant' }>['content'][number]
type Shape =
  | 'skip'
  | 'text'
  | 'standalone'
  | 'hidden'
  | 'hidden-device'
  | { kind: 'hidden-thought'; preview: string }
  | Omit<Extract<Activity, { kind: 'thought' }>, keyof Origin>
  | Omit<Extract<Activity, { kind: 'tool' }>, keyof Origin>

const tools = new WeakMap<Tool, Shape>()

function classify(tool: Tool): Shape {
  if (keepSeparate(tool)) {
    return 'standalone'
  }

  if (isSilentTool(tool.toolName)) {
    return 'skip'
  }

  if (tool.result === undefined && tool.completedAt !== undefined) {
    return 'standalone'
  }

  return { kind: 'tool', tool, pending: tool.result === undefined }
}

function toolShape(part: Tool, options: ActivityOptions, running: boolean): Shape {
  if (options.visibility === 'hide-all' || options.visibility === 'zen') {
    const sealed = part.result === undefined && part.completedAt !== undefined
    if (!sealed && dedicatedSurface(part)) {
      return 'standalone'
    }
    if (isSilentTool(part.toolName) && !toolCallFailed(part)) {
      return 'skip'
    }
    return ranOnUserDevice(part.args) ? 'hidden-device' : 'hidden'
  }
  let item = tools.get(part)
  if (!item) {
    item = classify(part)
    tools.set(part, item)
  }
  if (typeof item === 'string' || item.kind !== 'tool') {
    return item
  }
  if (item.pending && !running) {
    return 'standalone'
  }
  const { visibility } = options
  if (options.tools && (visibility === 'all' || (visibility === 'hide-successful' && item.pending))) {
    return item
  }
  // A hidden tool still ends the preceding stretch of streaming prose. Keep
  // the local-device disclosure even when hiding the underlying command.
  return ranOnUserDevice(part.args) ? 'hidden-device' : 'hidden'
}

function shape(part: Part, options: ActivityOptions, running: boolean): Shape {
  switch (part.type) {
    case 'text':
      return part.text.trim() ? 'text' : 'skip'
    case 'reasoning': {
      const preview = options.reasoning && thoughtPreview(part.text)
      if (!preview) {
        return 'skip'
      }
      if (options.visibility === 'zen' || options.visibility === 'hide-all') {
        return { kind: 'hidden-thought', preview }
      }

      return { kind: 'thought', preview }
    }
    case 'tool-call':
      return toolShape(part, options, running)
    default:
      return 'standalone'
  }
}

/** Memoize per response, not per thread publication. Old turns only check
 * message identity. A text-only append does not change even the active layout. */
export function activitySelector(ids: readonly string[], options: ActivityOptions) {
  const prior = new Map<string, { message: ThreadMessage; shapes: Shape[] }>()
  let last: TurnLayout | undefined

  return (messages: readonly ThreadMessage[]) => {
    let changed = !last

    for (const id of ids) {
      const message = messages[threadMessageIndex(messages, id)]
      const before = prior.get(id)

      if (message === before?.message) {
        continue
      }
      if (!message) {
        prior.delete(id)
        changed = true
        continue
      }

      const running = options.active && message.status?.type === 'running'
      const shapes: Shape[] =
        message.role === 'assistant' ? message.content.map(part => shape(part, options, running)) : []
      prior.set(id, { message, shapes })
      changed ||=
        !before ||
        before.message.status?.type !== message.status?.type ||
        before.message.metadata?.custom?.interrupted !== message.metadata?.custom?.interrupted ||
        before.message.metadata?.custom?.durationS !== message.metadata?.custom?.durationS ||
        before.message.metadata?.custom?.interim !== message.metadata?.custom?.interim ||
        before.shapes.length !== shapes.length ||
        shapes.some(
          (s, i) => !sameShape(s, before.shapes[i]) || changedCall(message.content[i], before.message.content[i])
        )
    }

    if (!last || changed) {
      last = layout(ids, prior, options)
    }

    return last
  }
}

// A recovered result can change the owner even if both shapes stay hidden.
function changedCall(part: ThreadMessage['content'][number], prior: ThreadMessage['content'][number]) {
  return (
    part.type === 'tool-call' &&
    (prior?.type !== 'tool-call' ||
      part.toolCallId !== prior.toolCallId ||
      (part.result === undefined) !== (prior.result === undefined))
  )
}

function sameShape(a: Shape, b: Shape | undefined): boolean {
  return (
    a === b ||
    (typeof a === 'object' &&
      (a.kind === 'thought' || a.kind === 'hidden-thought') &&
      typeof b === 'object' &&
      b.kind === a.kind &&
      a.preview === b.preview)
  )
}

export function activeCall(item: Activity) {
  return item.kind === 'tool' && item.pending
}

function nextQuietLive(
  current: Step | undefined,
  part: ThreadMessage['content'][number] | undefined,
  item: Shape,
  id: string,
  index: number,
  tools: boolean
): Step | undefined {
  if (typeof item === 'object' && item.kind === 'hidden-thought') {
    const entry: Activity = { kind: 'thought', preview: item.preview, id, index }
    return current?.entries.some(activeCall)
      ? { ...current, entries: [...current.entries, entry] }
      : { entries: [entry], index }
  }
  if ((item === 'hidden' || item === 'hidden-device') && part?.type === 'tool-call') {
    if (tools && part.result === undefined && (part as Tool).completedAt === undefined) {
      const entry: Activity = { kind: 'tool', tool: part, pending: true, id, index }
      return current ? { ...current, entries: [...current.entries, entry] } : { entries: [entry], index }
    }
    const pending = current?.entries.filter(activeCall) ?? []
    return pending.length ? { entries: pending, index: pending[0].index } : undefined
  }
  return undefined
}

// Only fold explicitly sealed commentary once another reply has arrived.
// A background delivery ends the stretch: do not hide its preceding answer.
function sealedCommentary(ids: readonly string[], rows: Map<string, { message: ThreadMessage; shapes: Shape[] }>) {
  const commentary = new Set<string>()
  const answering = new Set<string>()
  let sealed: string | undefined
  for (const id of ids) {
    const row = rows.get(id)
    if (row?.message.role !== 'assistant') {
      sealed = undefined
      answering.clear()
    } else if (row.shapes.includes('text')) {
      answering.add(id)
      if (sealed) {
        commentary.add(sealed)
      }
      sealed = row.message.metadata.custom?.interim === true ? id : undefined
    }
  }
  return { commentary, answering }
}

// A live call can also be present in a sealed history row. Prefer the
// actual result, never a placeholder. Do not merge retries by name or args.
function callOwners(ids: readonly string[], rows: Map<string, { message: ThreadMessage }>) {
  const owners = new Map<string, { id: string; index: number; resolved: boolean }>()
  for (const id of ids) {
    const message = rows.get(id)?.message
    if (message?.role !== 'assistant') {
      continue
    }
    message.content.forEach((part, index) => {
      if (part.type !== 'tool-call' || !part.toolCallId) {
        return
      }
      const prior = owners.get(part.toolCallId)
      if (!prior || (!prior.resolved && part.result !== undefined)) {
        owners.set(part.toolCallId, { id, index, resolved: part.result !== undefined })
      }
    })
  }
  return owners
}

function isHiddenItem(item: Shape): boolean {
  return item === 'hidden' || item === 'hidden-device' || (typeof item === 'object' && item.kind === 'hidden-thought')
}

type NonStepShape = Extract<Shape, string | { kind: 'hidden-thought' }>

function isNonStepItem(item: Shape): item is NonStepShape {
  return typeof item === 'string' || item.kind === 'hidden-thought'
}

function layout(
  ids: readonly string[],
  rows: Map<string, { message: ThreadMessage; shapes: Shape[] }>,
  { active, expanded, tools, visibility }: ActivityOptions
): TurnLayout {
  const owners = callOwners(ids, rows)
  const quiet = visibility === 'hide-all' || visibility === 'zen'
  let hasActivity = false
  const prose = new Map<string, Set<number>>()
  let interrupted = false
  let hiddenDevice = false
  let duration: number | undefined
  const parts: TurnLayout['parts'] = new Map()
  let step: Step | undefined
  let live: Step | undefined
  let quietLive: Step | undefined
  let replying = false

  for (const id of ids) {
    const row = rows.get(id)
    if (!row || row.message.role !== 'assistant') {
      // Non-assistant rows inside a response section are background deliveries.
      hasActivity ||= !!row
      step = undefined
      live = undefined
      quietLive = undefined
      replying = false
      continue
    }
    const items: (number | Step)[] = []
    parts.set(id, items)
    const custom = row.message.metadata?.custom
    interrupted = custom?.interrupted === true
    if (typeof custom?.durationS === 'number') {
      duration = custom.durationS
    }
    const text = new Set<number>()
    prose.set(id, text)
    const running = active && row.message.status?.type === 'running'
    if (!running) {
      quietLive = undefined
    }
    row.shapes.forEach((item, index) => {
      const part = row.message.content[index]
      const owner = part?.type === 'tool-call' && owners.get(part.toolCallId)
      if (owner && (owner.id !== id || owner.index !== index)) {
        return
      }
      if (item === 'skip') {
        return
      }
      if (item === 'text') {
        text.add(index)
      }
      replying = running && item === 'text'
      if (isNonStepItem(item)) {
        const hidden = isHiddenItem(item)
        hasActivity ||= hidden
        hiddenDevice ||= item === 'hidden-device'
        if (!hidden || expanded) {
          items.push(index)
        }
        if (quiet && running) {
          quietLive = nextQuietLive(quietLive, part, item, id, index, tools)
        }
        step = undefined
        live = undefined
        return
      }
      // An inline diff is a review surface. Keep it as a single step, in
      // sequence, so expanding the finished turn restores the actual edit.
      const edit = item.kind === 'tool' && isFileEditTool(item.tool.toolName)
      if (!step || edit) {
        step = { entries: [], index }
        items.push(step)
      }
      step.entries.push({ ...item, id, index })
      live = running ? step : undefined
      if (edit) {
        step = undefined
      }
    })
  }

  if (live && live.entries.at(-1)?.kind !== 'thought' && !live.entries.some(activeCall)) {
    live = undefined
  }
  if (live) {
    parts.get(live.entries[0].id)?.pop()
  }
  return {
    parts,
    hasActivity,
    live: live ?? quietLive,
    replying,
    interrupted,
    duration,
    prose,
    hiddenDevice,
    ...sealedCommentary(ids, rows)
  }
}
