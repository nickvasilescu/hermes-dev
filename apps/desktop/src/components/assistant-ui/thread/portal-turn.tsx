import './portal-turn.css'

import { MessagePrimitive, ThreadPrimitive, useAuiState } from '@assistant-ui/react'
import { useStore } from '@nanostores/react'
import { createContext, type ReactNode, use, useEffect, useMemo, useRef, useState } from 'react'

import { useSessionView } from '@/app/chat/session-view'
import { TurnClockContext } from '@/components/assistant-ui/tool/fallback'
import { ranOnUserDevice, UserDeviceMark } from '@/components/assistant-ui/tool/user-device-badge'
import { Codicon } from '@/components/ui/codicon'
import { useViewedInterval } from '@/hooks/use-viewed-interval'
import { useI18n } from '@/i18n'
import { sessionCompacting } from '@/store/compaction'
import { useReplyAwaitingContinuation } from '@/store/paused-replies'
import { $reasoningCollapsedByDefault, $showReasoning } from '@/store/reasoning-disclosure'
import { $showToolActivity } from '@/store/tool-activity'
import { $toolProgressFor, formatToolProgress } from '@/store/tool-progress'
import { setToolDisclosureOpen } from '@/store/tool-view'
import { $turnVisibility, useRevealTurnActivity } from '@/store/turn-visibility'

import { MessageMode } from './message-mode'
import { MESSAGE_PARTS_COMPONENTS, TurnDetailsContext } from './message-parts'
import { PortalWait } from './status'
import { stepSummary } from './step-summary'
import { TimelineTimestamp } from './timeline-timestamp'
import { activeCall, type Activity, activitySelector, type Step, type TurnLayout } from './turn-activity-plan'
import { formatTurnTime, useTurnCopy } from './turn-copy'
import { type TurnWorkFold, workFolded } from './turn-work-fold'

interface VisibleParts {
  parts: TurnLayout['parts']
  hideBackground: boolean
  hasHeader: boolean
  liveStep: boolean
  stopped: boolean
  visibleText: Set<string>
}

export const PortalPartsContext = createContext<VisibleParts | null>(null)

function WorkingClock() {
  const copy = useTurnCopy()
  const start = useStore(useSessionView().$turnStartedAt)
  const [mounted] = useState(Date.now)
  const ref = useRef<HTMLSpanElement>(null)
  const label = () => copy.working(formatTurnTime((Date.now() - (start ?? mounted)) / 1000))

  useViewedInterval(() => {
    if (ref.current) {
      ref.current.textContent = label()
    }
  }, 1000)

  return <span ref={ref}>{label()}</span>
}

interface TurnDisclosure {
  open: boolean
  toggle: () => void
}

/** Stable parent even when an empty response becomes a trace or a tool. */
function LiveActivity({ disclosure, step, tools }: { disclosure?: TurnDisclosure; step?: Step; tools: boolean }) {
  const ref = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const node = ref.current
    if (!node || typeof IntersectionObserver === 'undefined') {
      return
    }
    const observer = new IntersectionObserver(([entry]) => {
      node.toggleAttribute(
        'data-seen',
        entry.isIntersecting && entry.intersectionRect.width > 0 && entry.intersectionRect.height > 0
      )
    })
    observer.observe(node)

    return () => observer.disconnect()
  }, [])

  const toolActive = Boolean(step?.entries.some(activeCall))

  return (
    <div data-slot="turn-live-activity" ref={ref}>
      <PortalWait disclosure={disclosure} toolActive={toolActive} tools={tools}>
        {step && <StepRow disclosure={disclosure} key={entryKey(step.entries[0])} live step={step} />}
      </PortalWait>
    </div>
  )
}

const entryKey = ({ id, index }: Activity) => `${id}:${index}`
const DetailContext = createContext(0)

// Re-enter the original message/part providers on expansion, so diffs, tool
// drawers and markdown keep their native actions and message identity.
function Detail() {
  const index = use(DetailContext)

  const thought = useAuiState(s => {
    const part = s.message.content[index]
    return part?.type === 'reasoning' ? (part as { timestamp?: number; completedAt?: number }) : null
  })

  return (
    <>
      {thought && <TimelineTimestamp completedAt={thought.completedAt} timestamp={thought.timestamp} />}
      <MessagePrimitive.PartByIndex components={MESSAGE_PARTS_COMPONENTS} index={index} />
    </>
  )
}

const detailComponents = { Message: Detail }

function Entry({ entry, grouped, latest }: { entry: Activity; grouped: boolean; latest: boolean }) {
  const collapsed = useStore($reasoningCollapsedByDefault)
  const [manual, setManual] = useState<boolean | null>(null)
  const { t } = useI18n()
  const open = manual ?? (latest && !collapsed)
  const body = (
    <DetailContext.Provider value={entry.index}>
      <ThreadPrimitive.Unstable_MessageById components={detailComponents} messageId={entry.id} />
    </DetailContext.Provider>
  )
  if (!grouped || entry.kind === 'tool') {
    return body
  }

  return (
    <div className="min-w-0">
      <button aria-expanded={open} className="turn-signal" onClick={() => setManual(!open)} type="button">
        <Codicon name="thinking" size="1rem" />
        <span className="truncate">
          {open ? (latest ? t.assistant.thread.thinking : t.assistant.thread.thought) : entry.preview}
        </span>
        <Codicon className="turn-chevron" name="chevron-right" size="0.8rem" />
      </button>
      {open && body}
    </div>
  )
}

function Details({ entries, live }: { entries: Activity[]; live: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const node = box.current
    if (!live || !node || !content.current) {
      return
    }
    let pinned = true
    const scroll = () => {
      pinned = node.scrollHeight - node.clientHeight - node.scrollTop <= 8
    }
    const observer = new ResizeObserver(() => {
      if (pinned) {
        node.scrollTop = node.scrollHeight
      }
    })
    node.addEventListener('scroll', scroll, { passive: true })
    observer.observe(content.current)

    return () => {
      node.removeEventListener('scroll', scroll)
      observer.disconnect()
    }
  }, [live])

  return (
    <div className="turn-details" ref={box}>
      <div className="flex min-w-0 flex-col gap-1" ref={content}>
        {entries.map(entry => (
          <Entry
            entry={entry}
            grouped={entries.length > 1}
            key={entryKey(entry)}
            latest={live && entry === entries.at(-1)}
          />
        ))}
      </div>
    </div>
  )
}

function ToolProgress({ id }: { id: string }) {
  const session = useStore(useSessionView().$runtimeId)
  const progress = useStore(useMemo(() => $toolProgressFor(session ?? '', id), [session, id]))

  return progress ? <span className="truncate">{formatToolProgress(progress)}</span> : null
}

function StepRow({ disclosure, live = false, step }: { disclosure?: TurnDisclosure; live?: boolean; step: Step }) {
  const { t, locale } = useI18n()
  const collapsed = useStore($reasoningCollapsedByDefault)
  const [expanded, setExpanded] = useState<boolean | null>(null)
  const { icon, label, preview, call } = stepSummary(step.entries, live, locale, t.assistant.thread)
  const open = disclosure ? disclosure.open : (expanded ?? (live && !!preview && !collapsed))
  const showPreview = Boolean(preview && (!open || disclosure))
  const device = step.entries.some(item => item.kind === 'tool' && ranOnUserDevice(item.tool.args))
  const onClick = disclosure ? disclosure.toggle : () => setExpanded(!open)

  return (
    <div data-slot="turn-step">
      <button aria-expanded={open} className="turn-signal" data-slot="turn-step-toggle" onClick={onClick} type="button">
        <Codicon name={icon} size="1rem" />
        <span className="min-w-0 text-start">
          {showPreview && <span className={live ? 'turn-preview turn-shine' : 'block truncate'}>{preview}</span>}
          {(!live || !showPreview) && <span className={live ? 'turn-shine' : 'block truncate'}>{label}</span>}
        </span>
        {call?.toolCallId && (!open || disclosure) && <ToolProgress id={call.toolCallId} />}
        {device && <UserDeviceMark />}
        <Codicon className="turn-chevron" name="chevron-right" size="0.8rem" />
      </button>
      {open && !disclosure && <Details entries={step.entries} live={live} />}
    </div>
  )
}

export function PortalParts({ items }: { items: (number | Step)[] }) {
  return items.map(item => {
    // A single finished call already has a one-line native disclosure. Preserve
    // its focus, auto-retraction and inline diff rather than nesting toggles.
    if (typeof item !== 'number' && (item.entries.length > 1 || item.entries[0].kind === 'thought')) {
      return <StepRow key={`step:${item.index}`} step={item} />
    }
    const index = typeof item === 'number' ? item : item.index
    return <MessagePrimitive.PartByIndex components={MESSAGE_PARTS_COMPONENTS} index={index} key={index} />
  })
}

interface PortalTurnProps {
  active: boolean
  children: ReactNode
  disclosureId: string
  fold: TurnWorkFold | null
  ids: readonly string[]
  open: boolean
  tail: boolean
}

interface Display {
  active: boolean
  open: boolean
  reveal: boolean
  zen: boolean
}

// Only prose and work participate. Consent, questions and media stay
// at the original part even if the entire surrounding message is folded.
function present(layout: TurnLayout, fold: TurnWorkFold | null, display: Display) {
  const { active, open, reveal, zen } = display
  const parts: TurnLayout['parts'] = new Map()
  const visibleText = new Set<string>()
  let expandable = false
  for (const [id, items] of layout.parts) {
    const text = layout.prose.get(id)
    const answering = active && layout.answering.has(id)
    const visible = items.filter(item => {
      if (typeof item !== 'number') {
        expandable = true
        return active || open
      }
      if (!text?.has(item)) {
        return true
      }
      const interim = layout.commentary.has(id) || (fold && workFolded(fold, id, item))
      if (interim) {
        expandable = true
      }
      const hidden = !open && (zen ? answering || interim : interim && !active)
      if (hidden && !reveal) {
        return false
      }
      visibleText.add(id)
      return true
    })
    parts.set(id, visible)
  }
  return { parts, visibleText, expandable }
}

interface HeaderProps {
  active: boolean
  toggle: () => void
  duration?: number
  expandable: boolean
  open: boolean
  stopped: boolean
  userDevice: boolean
}

function Header({ active, toggle, duration, expandable, open, stopped, userDevice }: HeaderProps) {
  const copy = useTurnCopy()
  const { t } = useI18n()
  const thread = t.assistant.thread
  const time = duration === undefined ? null : formatTurnTime(duration)
  const worked = time ? thread.workedFor(time) : thread.worked
  const label = stopped ? (time ? copy.stopped(time) : thread.responseStopped) : worked

  return (
    <div data-slot="turn-header">
      {expandable ? (
        <div data-slot="aui_turn-work-summary">
          <button
            aria-expanded={open}
            className="turn-signal"
            data-slot="disclosure-row-toggle"
            onClick={toggle}
            type="button"
          >
            {active ? <WorkingClock /> : <span>{label}</span>}
            {userDevice && <UserDeviceMark />}
            <Codicon className="turn-chevron" name="chevron-right" size="0.8rem" />
          </button>
        </div>
      ) : active ? (
        <WorkingClock />
      ) : (
        <span>{label}</span>
      )}
    </div>
  )
}

function useTurnDisplay(disclosureId: string, savedOpen: boolean) {
  const mode = use(MessageMode)
  const saved = useStore($turnVisibility)
  const tools = useStore($showToolActivity)
  const messages = mode === 'messages'
  const visibility = messages ? 'zen' : mode === 'details' ? 'all' : saved
  const quiet = visibility === 'zen' || visibility === 'hide-all'
  // A detailed turn left open in Show all must not defeat Hide all.
  const [expandedMode, setExpandedMode] = useState<typeof visibility | null>(null)
  if (expandedMode && expandedMode !== visibility) {
    setExpandedMode(null)
  }
  const open = quiet ? expandedMode === visibility : savedOpen
  const toggle = () => (quiet ? setExpandedMode(open ? null : visibility) : setToolDisclosureOpen(disclosureId, !open))
  return {
    open,
    quiet,
    toggle,
    minimal: messages && saved !== 'zen' && saved !== 'hide-all',
    tools: mode === 'details' || tools,
    visibility
  }
}

function useTurnStatus(active: boolean, tail: boolean, layout: TurnLayout, display: ReturnType<typeof useTurnDisplay>) {
  const { visibility } = display
  const view = useSessionView()
  const runtimeId = useStore(view.$runtimeId)
  const paused = useReplyAwaitingContinuation(useStore(view.$storedId), runtimeId)
  const compacting = useStore(useMemo(() => sessionCompacting(runtimeId), [runtimeId]))
  return {
    stopped: !active && layout.interrupted && !(paused && tail),
    working: active && (!layout.replying || compacting || visibility === 'zen')
  }
}

function turnHeaderState(
  active: boolean,
  working: boolean,
  display: ReturnType<typeof useTurnDisplay>,
  layout: TurnLayout,
  visibleExpandable: boolean
) {
  const { minimal, open, quiet, toggle, visibility } = display
  const canExpandQuiet = quiet && !minimal && (layout.hasActivity || visibleExpandable)
  const expandable = (!active || (open && !working)) && (quiet ? canExpandQuiet : visibleExpandable)
  const liveDisclosure = active && canExpandQuiet ? { open, toggle } : undefined
  const hasHeader = (active && !minimal) || expandable || (visibility !== 'zen' && layout.duration !== undefined)
  return { expandable, hasHeader, liveDisclosure }
}

export function PortalTurn({ active, children, disclosureId, fold, ids, open: savedOpen, tail }: PortalTurnProps) {
  const display = useTurnDisplay(disclosureId, savedOpen)
  const { open, quiet, toggle, tools, visibility } = display
  const zen = visibility === 'zen'
  const reveal = useRevealTurnActivity()
  const expanded = quiet && (open || reveal)
  const reasoning = useStore($showReasoning)
  const select = useMemo(
    () => activitySelector(ids, { active, expanded, tools, reasoning, visibility }),
    [ids, active, expanded, tools, reasoning, visibility]
  )
  const layout = useAuiState(s => select(s.thread.messages))
  const { stopped, working } = useTurnStatus(active, tail, layout, display)
  const visible = useMemo(
    () => present(layout, fold, { active, open, reveal, zen }),
    [layout, fold, active, open, reveal, zen]
  )
  const duration = fold?.durationS ?? layout.duration
  const {
    expandable,
    hasHeader: baseHeader,
    liveDisclosure
  } = turnHeaderState(active, working, display, layout, visible.expandable)
  const hasHeader = baseHeader || stopped || (!zen && duration !== undefined)
  const hideBackground = quiet && !expanded
  const liveStep = Boolean(layout.live)
  const context = useMemo(
    () => ({ ...visible, hideBackground, hasHeader: hasHeader || zen, liveStep, stopped }),
    [visible, hideBackground, hasHeader, zen, liveStep, stopped]
  )

  return (
    <TurnClockContext.Provider value={active}>
      <PortalPartsContext.Provider value={context}>
        <div className="flex min-w-0 flex-col gap-(--scaffold-block-gap)" data-slot="aui_response-group">
          {hasHeader && (
            <Header
              active={active}
              duration={duration}
              expandable={expandable}
              open={open}
              stopped={stopped}
              toggle={toggle}
              userDevice={layout.hiddenDevice || !!fold?.userDevice}
            />
          )}
          {layout.hiddenDevice && !expandable && (
            <div className="flex">
              <UserDeviceMark />
            </div>
          )}
          <TurnDetailsContext.Provider value={expanded}>{children}</TurnDetailsContext.Provider>
          {working && <LiveActivity disclosure={liveDisclosure} step={layout.live} tools={tools} />}
        </div>
      </PortalPartsContext.Provider>
    </TurnClockContext.Provider>
  )
}
