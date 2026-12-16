import { describe, expect, it } from 'vitest'

import { FIND_WAIT_MS, type FindInChatDeps, REFOCUS_AFTER_MS, runFindInChat, STABLE_FRAMES } from './find-in-chat'

/** A fake clock: frames run one at a time, timers when the clock passes them. */
function harness({ shownAfter = 0, routeChangesAt = [] as number[] } = {}) {
  let frameNo = 0
  let clock = 0
  let shown = shownAfter === 0
  let route = '#/old'
  let focused = false
  const frames: (() => void)[] = []
  const timers: { at: number; run: () => void }[] = []
  const calls: string[] = []

  const deps: FindInChatDeps = {
    barFocused: () => focused,
    frame: callback => void frames.push(callback),
    later: (run, ms) => void timers.push({ at: clock + ms, run }),
    now: () => clock,
    open: () => calls.push('open'),
    openBar: () => calls.push(`bar@${frameNo}`),
    route: () => route,
    shown: () => shown
  }

  const step = () => {
    frameNo += 1
    clock += 16

    if (frameNo === shownAfter) {
      shown = true
    }

    if (routeChangesAt.includes(frameNo)) {
      route = `#/chat-${frameNo}`
    }

    frames.shift()?.()

    for (const timer of timers.filter(t => t.at <= clock)) {
      timers.splice(timers.indexOf(timer), 1)
      timer.run()
    }
  }

  return {
    calls,
    deps,
    focus: () => {
      focused = true
    },
    pending: () => frames.length,
    run: (n: number) => {
      for (let i = 0; i < n; i += 1) {
        step()
      }
    }
  }
}

describe('runFindInChat', () => {
  it('opens the bar at once over the chat already in front', () => {
    const h = harness()

    runFindInChat(h.deps)

    expect(h.calls).toEqual(['bar@0'])
  })

  it('opens the chat, then the bar once the chat is in front and the route holds still', () => {
    const h = harness({ routeChangesAt: [2], shownAfter: 2 })

    runFindInChat(h.deps)
    h.run(10)

    expect(h.calls[0]).toBe('open')
    // Shown and the route moved on frame 2; it must then hold for STABLE_FRAMES frames.
    expect(h.calls[1]).toBe(`bar@${2 + STABLE_FRAMES}`)
  })

  it('takes the input back once when the closing menu handed focus to its row', () => {
    const h = harness()

    runFindInChat(h.deps)
    h.run(Math.ceil(REFOCUS_AFTER_MS / 16) + 1)

    expect(h.calls.filter(call => call.startsWith('bar'))).toHaveLength(2)
  })

  it('leaves a focused bar alone', () => {
    const h = harness()

    runFindInChat(h.deps)
    h.focus()
    h.run(Math.ceil(REFOCUS_AFTER_MS / 16) + 1)

    expect(h.calls.filter(call => call.startsWith('bar'))).toHaveLength(1)
  })

  it('gives up when the chat never comes to the front', () => {
    const h = harness({ shownAfter: -1 })

    runFindInChat(h.deps)
    h.run(Math.ceil(FIND_WAIT_MS / 16) + 5)

    expect(h.calls).toEqual(['open'])
    expect(h.pending()).toBe(0)
  })
})
