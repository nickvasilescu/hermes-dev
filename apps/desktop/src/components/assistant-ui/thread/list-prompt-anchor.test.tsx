import { AssistantRuntimeProvider, type ThreadMessage } from '@assistant-ui/react'
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { useRuntimeMessageRepository } from '@/app/chat/runtime-repository'
import type { ChatMessage } from '@/lib/chat-messages'
import { useIncrementalExternalStoreRuntime } from '@/lib/incremental-external-store-runtime'
import { $promptPinned } from '@/store/prompt-pin'
import { $shellChoice } from '@/store/shell-variant'
import { getThreadScrollPosition, requestScrollToBottom, saveThreadScrollPosition } from '@/store/thread-scroll'

import { stubThreadEnvironment, stubThreadViewportSize } from '../test-utils'

import { Thread } from '.'

stubThreadEnvironment()
stubThreadViewportSize()

const observers = new Map<Element, Set<ResizeObserverCallback>>()

class DrivenObserver {
  constructor(private readonly callback: ResizeObserverCallback) {}

  observe(target: Element) {
    observers.set(target, (observers.get(target) ?? new Set()).add(this.callback))
  }

  unobserve(target: Element) {
    observers.get(target)?.delete(this.callback)
  }

  disconnect() {
    for (const callbacks of observers.values()) {
      callbacks.delete(this.callback)
    }
  }
}

function resize(target: Element, height: number) {
  const entry = { target, contentRect: { height } } as ResizeObserverEntry

  act(() => {
    for (const callback of [...(observers.get(target) ?? [])]) {
      callback([entry], {} as ResizeObserver)
    }
  })
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 6; i++) {
      await new Promise<void>(resolve => window.setTimeout(resolve, 0))
    }
  })
}

const history: ChatMessage[] = [
  { id: 'stored-user', role: 'user', parts: [{ type: 'text', text: 'prior question' }] },
  { id: 'stored-reply', role: 'assistant', parts: [{ type: 'text', text: 'prior answer' }] }
]
const prompt: ChatMessage = { id: 'user-submit', role: 'user', parts: [{ type: 'text', text: 'new question' }] }
const sent = [...history, prompt]

interface HarnessProps {
  id?: string
  messages: ChatMessage[]
  running?: boolean
}

function Harness({ messages, running = false, id = 'session' }: HarnessProps) {
  const messageRepository = useRuntimeMessageRepository(messages)
  const runtime = useIncrementalExternalStoreRuntime<ThreadMessage>({
    messageRepository,
    isRunning: running,
    onNew: async () => {}
  })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread clampToComposer sessionId={id} sessionKey={id} />
    </AssistantRuntimeProvider>
  )
}

// jsdom has no layout. Model a long prior turn, the stage header and composer,
// and a variable-size reply respecting the minimum height of its flex group.
async function mountThread(id = 'session') {
  const { container, rerender } = render(<Harness id={id} messages={history} />)
  const viewport = container.querySelector<HTMLElement>('[data-slot="aui_thread-viewport"]')!
  const content = container.querySelector<HTMLElement>('[data-slot="aui_thread-content"]')!
  const clearance = container.querySelector<HTMLElement>('[data-slot="aui_composer-clearance"]')!
  const groups = () => content.querySelectorAll<HTMLElement>('[data-slot="aui_message-group"]')
  const header = 48
  const prior = 1500
  let height = 600
  let dock = 120
  let reply = 70
  content.style.paddingTop = `${header}px`
  Object.defineProperty(clearance, 'clientHeight', { get: () => dock })
  Object.defineProperties(viewport, {
    clientHeight: { get: () => height },
    scrollHeight: {
      get: () => {
        const turn = groups()[1]
        const tailHeight = turn ? Math.max(reply, Number.parseFloat(turn.style.minHeight) || 0) : 0

        return header + prior + tailHeight + dock
      }
    }
  })
  const layout = () => {
    const turn = groups()[1]
    if (turn) {
      resize(turn, viewport.scrollHeight - header - prior - dock)
      resize(turn.querySelector('[data-slot="aui_turn-pair"]')!, reply)
    }
    resize(content, viewport.scrollHeight)
  }
  await settle()
  layout()
  await settle()

  return {
    viewport,
    content,
    rerender,
    promptTop: () => header + prior - viewport.scrollTop,
    send: async () => {
      rerender(<Harness id={id} messages={sent} running />)
      await waitFor(() => expect(groups()).toHaveLength(2))
      layout()
    },
    grow: (px: number) => {
      reply = px
      layout()
    },
    resizePane: () => {
      height += 100
      dock -= 20
      resize(viewport, height)
      resize(clearance, dock)
      layout()
    }
  }
}

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', DrivenObserver)
  $shellChoice.set(true)
  window.localStorage.clear()
})

afterEach(() => {
  window.getSelection()?.removeAllRanges()
  cleanup()
  observers.clear()
  $promptPinned.set(true)
  $shellChoice.set(null)
})

describe('portal prompt anchoring', () => {
  it('places a sent prompt below the stage header and follows only once the reply fills the space', async () => {
    const thread = await mountThread()
    await thread.send()
    await settle()
    expect(Math.abs(thread.promptTop() - 48)).toBeLessThanOrEqual(1)

    thread.grow(240)
    thread.resizePane()
    await settle()
    expect(Math.abs(thread.promptTop() - 48)).toBeLessThanOrEqual(1)

    thread.grow(900)
    await settle()
    const { viewport } = thread
    expect(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight).toBeLessThanOrEqual(1)
  })

  it('lets even a small scroll-away beat same-frame growth, then follows again on jump', async () => {
    const thread = await mountThread()
    await thread.send()
    await settle()
    const { viewport } = thread
    const reading = viewport.scrollTop - 4
    fireEvent.wheel(viewport, { deltaY: -4 })
    viewport.scrollTop = reading
    fireEvent.scroll(viewport)
    thread.grow(900)
    await settle()
    expect(viewport.scrollTop).toBe(reading)

    const root = viewport.ownerDocument.documentElement
    root.setAttribute('data-renderer-animations-paused', '')
    try {
      act(() => requestScrollToBottom('session'))
      thread.grow(1100)
      await settle()
      expect(viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight).toBeLessThanOrEqual(1)
    } finally {
      root.removeAttribute('data-renderer-animations-paused')
    }
  })

  it('does not re-arm a reader who scrolled up within the near-bottom band before send', async () => {
    const thread = await mountThread()
    const { viewport } = thread
    const reading = viewport.scrollTop - 32
    fireEvent.wheel(viewport, { deltaY: -32 })
    viewport.scrollTop = reading
    fireEvent.scroll(viewport)
    await settle()
    await thread.send()
    await settle()
    expect(viewport.scrollTop).toBe(reading)
  })

  it('keeps a restored reading position stationary across a new run', async () => {
    saveThreadScrollPosition('session', { kind: 'offset', fromBottom: 300 })
    const thread = await mountThread()
    const reading = thread.viewport.scrollTop
    await thread.send()
    thread.grow(980)
    await settle()
    expect(thread.viewport.scrollTop).toBe(reading)
  })

  it('does not treat a resumed session with an optimistic tail as a new send', async () => {
    saveThreadScrollPosition('resumed', { kind: 'offset', fromBottom: 300 })
    const thread = await mountThread()
    thread.rerender(<Harness id="resumed" messages={sent} running />)
    await settle()
    thread.grow(70)
    await settle()
    expect(thread.viewport.scrollHeight).toBe(48 + 1500 + 70 + 120)
    expect(thread.viewport.scrollTop).toBe(thread.viewport.scrollHeight - 600 - 300)
  })

  it('remembers the offset from the real reply, not the unfilled space below it', async () => {
    const thread = await mountThread()
    await thread.send()
    await settle()
    const { viewport } = thread
    fireEvent.wheel(viewport, { deltaY: -600 })
    viewport.scrollTop = 900
    fireEvent.scroll(viewport)
    thread.grow(200)
    await settle()
    window.dispatchEvent(new Event('beforeunload'))
    expect(getThreadScrollPosition('session')).toEqual({ kind: 'offset', fromBottom: 368 })
  })

  it('drops unfilled space on a scoped jump or settlement, never in a sibling pane', async () => {
    const thread = await mountThread()
    const sibling = await mountThread('other')
    await thread.send()
    await sibling.send()
    await settle()

    const naturalHeight = 48 + 1500 + 70 + 120
    act(() => requestScrollToBottom('session'))
    expect(thread.viewport.scrollHeight).toBe(naturalHeight)
    expect(sibling.viewport.scrollHeight).toBeGreaterThan(naturalHeight)
    sibling.rerender(<Harness id="other" messages={sent} />)
    await settle()
    expect(sibling.viewport.scrollHeight).toBe(naturalHeight)
  })

  it('does not move a transcript selection when the optimistic prompt mounts', async () => {
    const thread = await mountThread()
    const reading = thread.viewport.scrollTop
    const range = thread.viewport.ownerDocument.createRange()
    range.selectNodeContents(thread.content.querySelector('[data-slot="aui_user-message-root"]')!)
    window.getSelection()?.addRange(range)
    await thread.send()
    await settle()
    expect(thread.viewport.scrollTop).toBe(reading)
  })

  it.each(['classic', 'unpinned'])('keeps the natural bottom on send in %s mode', async mode => {
    $shellChoice.set(mode !== 'classic')
    $promptPinned.set(mode !== 'unpinned')
    const thread = await mountThread()
    await thread.send()
    await settle()
    expect(Math.abs(thread.promptTop() - 410)).toBeLessThanOrEqual(1)
  })
})
