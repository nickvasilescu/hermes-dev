import type { ThreadMessage } from '@assistant-ui/react'
import { act, fireEvent, render, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import { PaneLifecycleContext, PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { closeFindBar, openFindBar } from '@/store/find-in-page'
import { $sessions } from '@/store/session'
import { $shellChoice } from '@/store/shell-variant'
import { makeSessionInfo } from '@/test/session-info'

import { assistantMessage, stubThreadEnvironment, ThreadRuntime, userMessage } from '../test-utils'

import { TIMELINE_REVEAL_EVENT } from './timeline-data'
import { countMessagesBelow } from './use-messages-below'

import { Thread } from '.'

stubThreadEnvironment()

const GROUP = '[data-slot="aui_message-group"]'
const VIEWPORT = '[data-slot="aui_thread-viewport"]'
const ROW_HEIGHT = 210
const VIEW_HEIGHT = 600

// Normal-flow layout for jsdom: account for real rows and any in-flow spacers,
// but give the list no information about turns it hasn't mounted yet.
function height(el: HTMLElement) {
  if (el.dataset.slot === 'branch-fork-marker') {
    return 42
  }
  return el.matches(GROUP) ? ROW_HEIGHT : Number.parseFloat(el.style.height) || 0
}

function extent(el: Element) {
  return Array.from(el.children).reduce((total, child) => total + height(child as HTMLElement), 0)
}

beforeEach(() => {
  window.localStorage.clear()
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches(VIEWPORT) ? VIEW_HEIGHT : height(this)
  })
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.clientHeight
  })
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) {
    let top = 0
    for (let node = this.previousElementSibling; node; node = node.previousElementSibling) {
      top += height(node as HTMLElement)
    }
    return top
  })
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
    return this.matches(VIEWPORT) ? extent(this.firstElementChild!) : this.clientHeight
  })
  return () => {
    vi.restoreAllMocks()
  }
})

function transcript(count: number): ThreadMessage[] {
  return Array.from({ length: count }, (_, index) => [
    userMessage(`u-${index}`, `prompt ${index}`),
    { ...assistantMessage(), id: `a-${index}` }
  ]).flat()
}

async function openThread() {
  const messages = transcript(120)
  const pane = (visible: boolean, items = messages, sessionKey = 'window') => (
    <PaneVisibleContext value={visible}>
      <PaneLifecycleContext value={visible ? 'visible' : 'hot-hidden'}>
        <ThreadRuntime messages={items}>
          <Thread sessionKey={sessionKey} />
        </ThreadRuntime>
      </PaneLifecycleContext>
    </PaneVisibleContext>
  )
  const ui = render(pane(true))
  const viewport = ui.container.querySelector<HTMLElement>(VIEWPORT)!
  const rows = () => [...viewport.querySelectorAll<HTMLElement>(GROUP)]
  const prompt = (id: number) => viewport.querySelector(`[data-message-id="u-${id}"]`)
  await waitFor(() => expect(prompt(119)).toBeTruthy())
  await act(async () => {
    await new Promise(resolve => window.setTimeout(resolve, 40))
  })
  return { ...ui, pane, viewport, rows, prompt }
}

function scroll(viewport: HTMLElement, top: number) {
  viewport.scrollTop = top
  fireEvent.scroll(viewport)
}

describe('transcript viewport', () => {
  it('keeps whole turns around the viewport, not the history traversed to get there', async () => {
    const { viewport, rows, prompt } = await openThread()
    for (let frame = 0; frame < 8; frame++) {
      await act(async () => {
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      })
    }
    const counts = [rows().length]
    expect(viewport.scrollTop).toBeGreaterThan(0)
    expect(viewport.scrollHeight - viewport.scrollTop).toBeCloseTo(VIEW_HEIGHT, -1)
    expect(prompt(119)?.closest('[data-slot="aui_turn-pair"]')?.textContent).toContain('done')
    fireEvent.wheel(viewport, { deltaY: -100 })
    for (const fraction of [0.5, 0, 0.8, 0.25, 1]) {
      scroll(viewport, Math.round(fraction * (viewport.scrollHeight - VIEW_HEIGHT)))
      counts.push(rows().length)
      const mounted = rows()
      expect(
        mounted.some(row => row.offsetTop <= viewport.scrollTop && row.offsetTop + ROW_HEIGHT > viewport.scrollTop)
      ).toBe(true)
      expect(
        mounted.some(
          row =>
            row.offsetTop < viewport.scrollTop + VIEW_HEIGHT &&
            row.offsetTop + ROW_HEIGHT >= viewport.scrollTop + VIEW_HEIGHT
        )
      ).toBe(true)
      if (fraction === 0) {
        expect(prompt(0)).toBeTruthy()
      }
    }
    expect(prompt(119)).toBeTruthy()
    expect(Math.max(...counts), `mounted counts: ${counts.join(', ')}`).toBeLessThanOrEqual(10)
  })

  it('makes offscreen text searchable only while find is open and retains the found row when closing', async () => {
    const { viewport, rows, prompt } = await openThread()
    expect(prompt(35)).toBeNull()
    act(() => openFindBar())
    try {
      expect(prompt(35)).toBeTruthy()
      scroll(viewport, prompt(35)!.closest<HTMLElement>(GROUP)!.offsetTop)
    } finally {
      act(() => closeFindBar())
    }
    expect(prompt(35)).toBeTruthy()
    expect(rows().length).toBeLessThan(10)
  })

  it('reveals an unmounted timeline target, then windows around the landing', async () => {
    const { viewport, rows, prompt } = await openThread()
    const controller = new AbortController()
    const complete = vi.fn()
    expect(prompt(40)).toBeNull()
    await act(async () => {
      viewport.dataset.timelineJumping = 'true'
      viewport.dispatchEvent(
        new CustomEvent(TIMELINE_REVEAL_EVENT, {
          detail: { id: 'u-40', signal: controller.signal, complete }
        })
      )
    })
    expect(complete).toHaveBeenCalledWith('u-40')
    scroll(viewport, prompt(40)!.closest<HTMLElement>(GROUP)!.offsetTop)
    await act(async () => {
      delete viewport.dataset.timelineJumping
    })
    expect(prompt(40)).toBeTruthy()
    expect(rows().length).toBeLessThan(10)
  })

  it('preserves the selected DOM range across a long scroll without accumulating every intervening row', async () => {
    const { viewport, rows, prompt } = await openThread()
    const selected = prompt(118)!
    const selection = window.getSelection()!
    selection.selectAllChildren(selected)
    const original = selection.toString()
    expect(original).toContain('prompt 118')
    try {
      fireEvent.wheel(viewport, { deltaY: -300 })
      scroll(viewport, 0)
      expect(prompt(0)).toBeTruthy()
      expect(prompt(118)).toBe(selected)
      expect(selection.toString()).toBe(original)
      expect(rows().length).toBeLessThan(10)
    } finally {
      selection.removeAllRanges()
      fireEvent(viewport.ownerDocument, new Event('selectionchange'))
    }
    expect(prompt(118)).toBeNull()
  })

  it('keeps a hidden reader’s window intact and skips layout on the reveal commit', async () => {
    const { viewport, rows, pane, rerender } = await openThread()
    fireEvent.wheel(viewport, { deltaY: -300 })
    scroll(viewport, 6500)
    const held = rows()
    const top = viewport.scrollTop
    fireEvent.scroll(viewport)
    const read = vi.fn(() => ROW_HEIGHT)
    Object.defineProperty(held[0], 'offsetHeight', { configurable: true, get: read })
    rerender(pane(false))
    rerender(pane(true))
    expect(rows().length).toBe(held.length)
    expect(rows().every((row, i) => row === held[i])).toBe(true)
    expect(read).not.toHaveBeenCalled()
    await act(async () => {
      await new Promise(resolve => window.setTimeout(resolve, 30))
    })
    expect(viewport.scrollTop).toBeCloseTo(top, -1)
  })

  it('counts the unmounted messages below the fold', async () => {
    const { viewport } = await openThread()
    fireEvent.wheel(viewport, { deltaY: -300 })
    scroll(viewport, 0)
    const content = viewport.firstElementChild as HTMLElement
    vi.spyOn(viewport, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 800, ROW_HEIGHT))
    for (const child of Array.from(content.children) as HTMLElement[]) {
      vi.spyOn(child, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, child.offsetTop, 800, height(child)))
    }
    expect(countMessagesBelow(viewport, content).count).toBe(238)
  })

  it('discards measurements and stale window indices on a switch to a shorter thread', async () => {
    const { viewport, rows, pane, rerender } = await openThread()
    fireEvent.wheel(viewport, { deltaY: -200 })
    scroll(viewport, 6000)
    rerender(pane(true, [userMessage('new', 'short thread')], 'new'))
    await waitFor(() => expect(rows()).toHaveLength(1))
    expect(viewport.textContent).toContain('short thread')
  })

  it('does not accumulate new turns while a retained reader is hidden', async () => {
    const { viewport, rows, pane, rerender, prompt } = await openThread()
    fireEvent.wheel(viewport, { deltaY: -300 })
    scroll(viewport, 0)
    const first = prompt(0)
    expect(first).toBeTruthy()
    rerender(pane(false))
    for (let size = 121; size <= 132; size++) {
      rerender(pane(false, transcript(size)))
      await waitFor(() => expect(prompt(size - 1)).toBeTruthy())
    }
    expect(prompt(0)).toBe(first)
    expect(rows().length).toBeLessThan(10)
  })

  it('includes text across a spacer when a selection spans distant rows, then releases it', async () => {
    const { viewport, rows, prompt } = await openThread()
    fireEvent.wheel(viewport, { deltaY: -300 })
    scroll(viewport, 0)
    const range = viewport.ownerDocument.createRange()
    range.setStartBefore(prompt(0)!)
    range.setEndAfter(prompt(119)!)
    const selection = window.getSelection()!
    selection.addRange(range)
    try {
      fireEvent(viewport.ownerDocument, new Event('selectionchange'))
      expect(selection.toString()).toContain('prompt 55')
    } finally {
      selection.removeAllRanges()
      fireEvent(viewport.ownerDocument, new Event('selectionchange'))
    }
    expect(rows().length).toBeLessThan(10)
  })

  it('releases the find fallback on a tab switch even when the bar closes in the next pane', async () => {
    const { rows, pane, rerender, prompt } = await openThread()
    act(() => openFindBar())
    try {
      expect(prompt(12)).toBeTruthy()
      rerender(pane(false))
    } finally {
      act(() => closeFindBar())
    }
    expect(rows().length).toBeLessThan(10)
    expect(prompt(119)).toBeTruthy()
  })

  it('keeps the live turn connected as new text arrives while reading history', async () => {
    const { viewport, prompt, rows, pane, rerender } = await openThread()
    const live = prompt(119)
    fireEvent.wheel(viewport, { deltaY: -300 })
    scroll(viewport, 0)
    const first = prompt(0)
    expect(first).toBeTruthy()
    const running = transcript(120)
    running[running.length - 1] = {
      ...running[running.length - 1],
      role: 'assistant',
      status: { type: 'running' },
      content: [{ type: 'text', text: 'live answer' }]
    } as ThreadMessage
    rerender(pane(true, running))
    await waitFor(() => expect(live?.closest(GROUP)?.textContent).toContain('live answer'))
    expect(prompt(119)).toBe(live)
    expect(prompt(0)).toBe(first)
    expect(viewport.scrollTop).toBe(0)
    expect(rows().length).toBeLessThan(10)
  })

  it('keeps the viewport on the newest turns when the first mounted row starts a branch', async () => {
    $shellChoice.set(true)
    const branch = makeSessionInfo({
      id: 'window',
      _branched_from: 'parent',
      parent_session_id: 'parent',
      fork_message_count: 230
    })
    $sessions.set([branch])
    try {
      const { viewport, prompt } = await openThread()
      const marker = viewport.querySelector('[data-slot="branch-fork-marker"]')
      expect(marker).toBeTruthy()
      expect(marker?.nextElementSibling).toBe(prompt(115)?.closest(GROUP))
      expect(prompt(117)).toBeTruthy()
      expect(viewport.scrollHeight - viewport.scrollTop).toBeCloseTo(VIEW_HEIGHT, -1)
    } finally {
      $sessions.set([])
      $shellChoice.set(null)
    }
  })
})
