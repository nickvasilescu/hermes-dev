import { AssistantRuntimeProvider, type ThreadMessage, useExternalStoreRuntime } from '@assistant-ui/react'
import { act, render } from '@testing-library/react'
import { useState } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PaneLifecycleContext, PaneVisibleContext } from '@/components/pane-shell/pane-visibility'

import { stubThreadEnvironment, stubThreadViewportSize } from '../test-utils'

import { stubPagedThreadLayout } from './paged-thread.fixture'
import { TranscriptWindowProvider, type TranscriptWindowValue } from './transcript-window'

import { Thread } from '.'

stubThreadEnvironment()
stubThreadViewportSize()

const CLIENT_H = 600
const scrollHeightNow = stubPagedThreadLayout(CLIENT_H)

beforeEach(() => window.localStorage.clear())

async function settle(ticks = 20) {
  await act(async () => {
    for (let tick = 0; tick < ticks; tick += 1) {
      await new Promise<void>(resolve => window.setTimeout(resolve, 0))
    }
  })
}

// Heavy enough that the transcript outgrows RENDER_BUDGET (600 units) and the
// list hides older turns behind "Show earlier" — the shape of a branched
// session that inherits a long parent history.
const heavyText = 'x'.repeat(5000)
const createdAt = new Date('2026-08-01T00:00:00.000Z')

function heavyTranscript(turns: number): ThreadMessage[] {
  return Array.from({ length: turns }, (_, index) => [
    {
      id: `u-${index}`,
      role: 'user',
      content: [{ type: 'text', text: heavyText }],
      attachments: [],
      createdAt,
      metadata: { custom: {} }
    } as ThreadMessage,
    {
      id: `a-${index}`,
      role: 'assistant',
      content: [{ type: 'text', text: heavyText }],
      status: { type: 'complete', reason: 'stop' },
      createdAt,
      metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: {} }
    } as ThreadMessage
  ]).flat()
}

function Harness({ messages }: { messages: ThreadMessage[] }) {
  const runtime = useExternalStoreRuntime<ThreadMessage>({ isRunning: false, messages, onNew: async () => {} })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <Thread sessionKey="long" />
    </AssistantRuntimeProvider>
  )
}

const mountedGroups = (container: HTMLElement) => container.querySelectorAll('[data-slot="aui_message-group"]').length

const prompts = (container: HTMLElement) =>
  [...container.querySelectorAll('[data-slot="aui_user-message-root"]')].map(node =>
    node.getAttribute('data-message-id')
  )

const turnOf = (promptId: string | null | undefined) => Number(promptId?.slice('u-'.length))

/**
 * A historical window holding 40 heavy turns whose next newer page is 80 more:
 * far more paint weight than the one pane budget a page used to add.
 */
function heavyNewerPage(sessionKey: string) {
  const held = heavyTranscript(40)
  const newer = heavyTranscript(120).slice(held.length)
  let publish!: (messages: ThreadMessage[]) => void

  const expandNewerWindow = vi.fn(async () => {
    publish([...held, ...newer])

    return true
  })

  function HistoricalHarness() {
    const [messages, setMessages] = useState(held)
    publish = setMessages

    const runtime = useExternalStoreRuntime<ThreadMessage>({ isRunning: false, messages, onNew: async () => {} })

    const value: TranscriptWindowValue = {
      olderAvailable: true,
      newerAvailable: true,
      isHistorical: true,
      expandWindow: vi.fn(async () => false),
      expandNewerWindow,
      returnToLatest: vi.fn()
    }

    return (
      <AssistantRuntimeProvider runtime={runtime}>
        <TranscriptWindowProvider value={value}>
          <Thread sessionKey={sessionKey} />
        </TranscriptWindowProvider>
      </AssistantRuntimeProvider>
    )
  }

  return { expandNewerWindow, HistoricalHarness }
}

async function settledGroupCount(container: HTMLElement): Promise<number> {
  let count = mountedGroups(container)

  for (let round = 0; round < 20; round += 1) {
    await settle(10)
    const next = mountedGroups(container)

    if (next === count) {
      return count
    }

    count = next
  }

  return count
}

describe('top-edge auto Show earlier', () => {
  it('pages older turns in when the reader wheels up at the clamped top, not mid-transcript', async () => {
    const turns = 60
    const { container } = render(<Harness messages={heavyTranscript(turns)} />)
    const viewport = container.querySelector('[data-slot="aui_thread-viewport"]') as HTMLElement

    // A page grows the scrollable range, not the number of mounted turns.
    const windowed = await settledGroupCount(container)

    expect(windowed).toBeGreaterThan(0)
    expect(windowed).toBeLessThan(turns)

    // Leave the bottom lock the way a reader does: a scroll-up event.
    viewport.scrollTop = scrollHeightNow() - CLIENT_H
    void act(() => viewport.dispatchEvent(new Event('scroll')))
    viewport.scrollTop = 2000
    void act(() => viewport.dispatchEvent(new Event('scroll')))
    await settle(5)

    const initialHeight = scrollHeightNow()
    void act(() => viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 })))
    await settle(5)

    expect(scrollHeightNow()).toBe(initialHeight)
    expect(prompts(container)).not.toContain('u-0')

    // At the clamped top the browser emits no further scroll events — only
    // the wheel says "I want to read earlier".
    viewport.scrollTop = 0
    void act(() => viewport.dispatchEvent(new Event('scroll')))
    await settle(5)
    const [before] = prompts(container)
    const distance = viewport.scrollHeight - viewport.scrollTop
    void act(() => viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 })))
    await settle()

    expect(scrollHeightNow()).toBeGreaterThan(initialHeight)
    expect(prompts(container)).toContain(before)
    expect(viewport.scrollHeight - viewport.scrollTop).toBe(distance)
    viewport.scrollTop = 0
    void act(() => viewport.dispatchEvent(new Event('scroll')))
    await settle()
    expect(turnOf(prompts(container)[0])).toBeLessThan(turnOf(before))
    expect(mountedGroups(container)).toBeLessThan(10)
  })

  it('suppresses auto Show earlier while a timeline jump lands at the top edge', async () => {
    const expandWindow = vi.fn(async () => true)
    const runtimeMessages = heavyTranscript(4)

    function HistoricalHarness() {
      const runtime = useExternalStoreRuntime<ThreadMessage>({
        isRunning: false,
        messages: runtimeMessages,
        onNew: async () => {}
      })

      const value: TranscriptWindowValue = {
        olderAvailable: true,
        newerAvailable: true,
        isHistorical: true,
        expandWindow
      }

      return (
        <AssistantRuntimeProvider runtime={runtime}>
          <TranscriptWindowProvider value={value}>
            <Thread sessionKey="hist-jump" />
          </TranscriptWindowProvider>
        </AssistantRuntimeProvider>
      )
    }

    const { container } = render(<HistoricalHarness />)
    const viewport = container.querySelector('[data-slot="aui_thread-viewport"]') as HTMLElement
    await settledGroupCount(container)

    viewport.dataset.timelineJumping = 'true'
    viewport.scrollTop = 0
    void act(() => viewport.dispatchEvent(new Event('scroll')))
    await settle(5)

    expect(expandWindow).not.toHaveBeenCalled()
  })

  it('pages newer messages when wheeling down at the bottom of a historical window, then returns to latest at EOF', async () => {
    const expandNewerWindow = vi.fn(async () => true)
    const returnToLatest = vi.fn()
    const runtimeMessages = heavyTranscript(4)

    function HistoricalHarness({ newerAvailable }: { newerAvailable: boolean }) {
      const runtime = useExternalStoreRuntime<ThreadMessage>({
        isRunning: false,
        messages: runtimeMessages,
        onNew: async () => {}
      })

      const value: TranscriptWindowValue = {
        olderAvailable: true,
        newerAvailable,
        isHistorical: true,
        expandWindow: vi.fn(async () => false),
        expandNewerWindow,
        returnToLatest
      }

      return (
        <AssistantRuntimeProvider runtime={runtime}>
          <TranscriptWindowProvider value={value}>
            <Thread sessionKey="hist-newer" />
          </TranscriptWindowProvider>
        </AssistantRuntimeProvider>
      )
    }

    const { container, rerender } = render(<HistoricalHarness newerAvailable />)
    const viewport = container.querySelector('[data-slot="aui_thread-viewport"]') as HTMLElement
    await settledGroupCount(container)

    // Scroll to the bottom of the historical page and wheel down: triggers expandNewerWindow.
    viewport.scrollTop = scrollHeightNow() - CLIENT_H
    void act(() => viewport.dispatchEvent(new Event('scroll')))
    await settle(5)
    void act(() => viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 })))
    await settle(5)

    expect(expandNewerWindow).toHaveBeenCalledOnce()
    expect(returnToLatest).not.toHaveBeenCalled()

    // Once newerAvailable is retired at EOF, wheeling down at the clamped bottom
    // seamlessly returns to the live tail.
    rerender(<HistoricalHarness newerAvailable={false} />)
    await settle(5)
    viewport.scrollTop = scrollHeightNow() - CLIENT_H
    void act(() => viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 })))
    await settle(5)

    expect(returnToLatest).toHaveBeenCalledOnce()
  })

  it('marks only the 1-node leaf wheel shield during wheel scrolling, never aui_thread-content', async () => {
    const { container } = render(<Harness messages={heavyTranscript(4)} />)
    const viewport = container.querySelector('[data-slot="aui_thread-viewport"]') as HTMLElement
    const content = container.querySelector('[data-slot="aui_thread-content"]') as HTMLElement
    const shield = container.querySelector('[data-slot="aui_wheel-scroll-shield"]') as HTMLElement

    await settledGroupCount(container)
    expect(shield).toBeTruthy()
    expect(shield.childElementCount).toBe(0)

    act(() => {
      viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -120 }))
      viewport.dispatchEvent(new Event('scroll'))
    })

    expect(shield.hasAttribute('data-wheel-scrolling')).toBe(true)
    expect(content.hasAttribute('data-wheel-scrolling')).toBe(false)
  })

  it('keeps every row the reader had mounted when a newer page heavier than one pane lands', async () => {
    const { expandNewerWindow, HistoricalHarness } = heavyNewerPage('hist-heavy-newer')
    const { container, getByText } = render(<HistoricalHarness />)
    await settledGroupCount(container)
    const mounted = prompts(container)

    expect(mounted).toContain('u-39')
    expect(mounted).not.toContain('u-0')

    act(() => getByText('Show newer messages').click())
    await settledGroupCount(container)

    expect(expandNewerWindow).toHaveBeenCalledOnce()
    expect(prompts(container)).toEqual(expect.arrayContaining([...mounted, 'u-40', 'u-119']))
  })

  it('reveals earlier rows on Show earlier while a newer page holds the mounted rows', async () => {
    const { HistoricalHarness } = heavyNewerPage('hist-pin-show-earlier')
    const { container, getByText } = render(<HistoricalHarness />)
    await settledGroupCount(container)
    act(() => getByText('Show newer messages').click())
    await settledGroupCount(container)
    const viewport = container.querySelector<HTMLElement>('[data-slot="aui_thread-viewport"]')!
    viewport.scrollTop = 0
    void act(() => viewport.dispatchEvent(new Event('scroll')))
    await settle()
    const [first] = prompts(container)

    act(() => getByText('Show earlier messages').click())
    await settledGroupCount(container)

    viewport.scrollTop = 0
    void act(() => viewport.dispatchEvent(new Event('scroll')))
    await settle()
    expect(turnOf(prompts(container)[0])).toBeLessThan(turnOf(first))
  })

  it('retains only the bounded window when a historical pane hides', async () => {
    const { HistoricalHarness } = heavyNewerPage('hist-pin-hidden')

    const pane = (visible: boolean) => (
      <PaneVisibleContext.Provider value={visible}>
        <PaneLifecycleContext.Provider value={visible ? 'visible' : 'hot-hidden'}>
          <HistoricalHarness />
        </PaneLifecycleContext.Provider>
      </PaneVisibleContext.Provider>
    )

    const { container, getByText, rerender } = render(pane(true))
    await settledGroupCount(container)
    act(() => getByText('Show newer messages').click())
    const held = await settledGroupCount(container)

    // Unmounted pages do not have to be dropped on a tab switch.
    rerender(pane(false))

    expect(held).toBeLessThan(10)
    expect(await settledGroupCount(container)).toBe(held)
  })

  it('returns to latest when a touch reader swipes up from the bottom of the last historical page', async () => {
    const returnToLatest = vi.fn()
    const runtimeMessages = heavyTranscript(4)

    function HistoricalHarness() {
      const runtime = useExternalStoreRuntime<ThreadMessage>({
        isRunning: false,
        messages: runtimeMessages,
        onNew: async () => {}
      })

      const value: TranscriptWindowValue = {
        olderAvailable: true,
        newerAvailable: false,
        isHistorical: true,
        expandWindow: vi.fn(async () => false),
        returnToLatest
      }

      return (
        <AssistantRuntimeProvider runtime={runtime}>
          <TranscriptWindowProvider value={value}>
            <Thread sessionKey="hist-touch" />
          </TranscriptWindowProvider>
        </AssistantRuntimeProvider>
      )
    }

    const { container } = render(<HistoricalHarness />)
    const viewport = container.querySelector('[data-slot="aui_thread-viewport"]') as HTMLElement
    await settledGroupCount(container)

    const touch = (type: string, ...clientY: number[]) =>
      act(() => {
        viewport.dispatchEvent(Object.assign(new Event(type), { touches: clientY.map(y => ({ clientY: y })) }))
      })

    const swipe = (...clientY: number[]) => {
      touch('touchstart', clientY[0])
      clientY.slice(1).forEach(y => touch('touchmove', y))
    }

    // A swipe that only carries the reader down to the bottom is not a request to leave.
    viewport.scrollTop = (scrollHeightNow() - CLIENT_H) / 2
    touch('touchstart', 400)
    viewport.scrollTop = scrollHeightNow() - CLIENT_H
    touch('touchmove', 300)
    await settle(5)
    expect(returnToLatest).not.toHaveBeenCalled()

    // From the clamped bottom, swiping up to read on is the request.
    swipe(400, 390, 340)
    await settle(5)
    expect(returnToLatest).toHaveBeenCalledOnce()
  })

  it('leaves a wheel a nested scroller owns, and a pinch-zoom, on the last historical page', async () => {
    const returnToLatest = vi.fn()
    const runtimeMessages = heavyTranscript(4)

    function HistoricalHarness() {
      const runtime = useExternalStoreRuntime<ThreadMessage>({
        isRunning: false,
        messages: runtimeMessages,
        onNew: async () => {}
      })

      const value: TranscriptWindowValue = {
        olderAvailable: true,
        newerAvailable: false,
        isHistorical: true,
        expandWindow: vi.fn(async () => false),
        returnToLatest
      }

      return (
        <AssistantRuntimeProvider runtime={runtime}>
          <TranscriptWindowProvider value={value}>
            <Thread sessionKey="hist-nested-wheel" />
          </TranscriptWindowProvider>
        </AssistantRuntimeProvider>
      )
    }

    const { container } = render(<HistoricalHarness />)
    const viewport = container.querySelector('[data-slot="aui_thread-viewport"]') as HTMLElement
    await settledGroupCount(container)
    viewport.scrollTop = scrollHeightNow() - CLIENT_H

    // An expanded tool result that still has output below its fold.
    const output = window.document.createElement('pre')
    output.style.overflowY = 'auto'
    container.querySelector('[data-slot="aui_message-group"]')!.append(output)

    // A file list scrolled to its end that contains its overscroll (FadeScroll):
    // the browser never chains that wheel to the transcript.
    const files = window.document.createElement('div')
    files.style.overflowY = 'auto'
    files.style.overscrollBehaviorY = 'contain'
    Object.defineProperty(files, 'scrollTop', { configurable: true, value: scrollHeightNow() - CLIENT_H })
    container.querySelector('[data-slot="aui_message-group"]')!.append(files)

    void act(() => output.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 120 })))
    void act(() => files.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 120 })))
    void act(() => viewport.dispatchEvent(new WheelEvent('wheel', { ctrlKey: true, deltaY: 120 })))
    await settle(5)
    expect(returnToLatest).not.toHaveBeenCalled()

    void act(() => viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: 120 })))
    await settle(5)
    expect(returnToLatest).toHaveBeenCalledOnce()
  })
})
