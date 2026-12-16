// @vitest-environment jsdom
import { act, fireEvent, render } from '@testing-library/react'
import { expect, it, vi } from 'vitest'

import { createClientSessionState } from '@/lib/chat-runtime'
import { $sessionStates } from '@/store/session-states'
import { retainListeningChat } from '@/store/voice-listening'

import { companionPose, OverviewCompanion } from './overview-companion'

it('paints the current tool before visibility or video playback, including on chat entry', () => {
  const old = $sessionStates.get()
  const chat = createClientSessionState('research-chat', [
    {
      id: 'a',
      role: 'assistant',
      parts: [{ type: 'tool-call', toolCallId: 'search', toolName: 'web_search', args: {} }]
    }
  ])
  $sessionStates.set({ ...old, research: chat })
  const props = { name: 'Hermes', profile: 'default', runtimeId: null }
  const view = render(<OverviewCompanion {...props} focusedId="other" status="ready" />)
  try {
    view.rerender(<OverviewCompanion {...props} focusedId="research-chat" key="research-chat" status="working" />)
    expect(view.container.querySelector('video')).toBeNull()
    expect(view.container.querySelector('[data-pose]')?.getAttribute('data-pose')).toBe('research')
    const still = () => view.container.querySelector('img')?.getAttribute('src')
    expect(still()).toBeTruthy()
    const research = still()
    view.rerender(<OverviewCompanion {...props} focusedId="other" key="other" status="working" />)
    expect(still()).toBeTruthy()
    expect(still()).not.toEqual(research)
  } finally {
    view.unmount()
    $sessionStates.set(old)
  }
})

it('follows only the current mic owner and rests after finishing a turn', () => {
  vi.useFakeTimers()
  const props = { focusedId: 'stored', name: 'Hermes', profile: 'default', runtimeId: 'runtime' }
  const view = render(<OverviewCompanion {...props} status="working" />)
  const pose = () => view.container.querySelector('[data-pose]')?.getAttribute('data-pose')
  try {
    expect(pose()).toBe('coding')
    view.rerender(<OverviewCompanion {...props} status="ready" />)
    expect(pose()).toBe('done')
    act(() => {
      vi.advanceTimersByTime(3600)
    })
    expect(pose()).toBe('idle')
    act(() => {
      vi.advanceTimersByTime(300000)
    })
    expect(pose()).toBe('sleep')
    let stopOther = () => {}
    act(() => {
      stopOther = retainListeningChat('other')
    })
    expect(pose()).toBe('sleep')
    let stop = () => {}
    act(() => {
      stop = retainListeningChat('runtime')
    })
    expect(pose()).toBe('listening')
    act(() => {
      stop()
      stopOther()
    })
    expect(pose()).toBe('idle')
  } finally {
    view.unmount()
    vi.useRealTimers()
  }
})

it('mounts video only when visible and respects changes to reduced motion', () => {
  const media = Object.assign(new EventTarget(), { matches: false })
  vi.stubGlobal('matchMedia', () => media)
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private notify: (entries: unknown[]) => void) {}
      observe() {
        this.notify([{ isIntersecting: true, intersectionRect: { width: 88, height: 88 } }])
      }
      disconnect() {}
    }
  )
  const props = { focusedId: 'chat', runtimeId: 'rt', name: 'Hermes', profile: 'default' }
  const view = render(<OverviewCompanion {...props} status="working" />)
  try {
    expect(view.container.querySelector('video')?.src).toContain('coding.webm')
    const clip = view.container.querySelector('video')!
    fireEvent.playing(clip)
    expect(clip.hasAttribute('data-transition')).toBe(false)
    view.rerender(<OverviewCompanion {...props} status="thinking" />)
    expect(view.container.querySelector('video[data-transition="crossfade"]')?.getAttribute('src')).toContain(
      'thinking.webm'
    )
    act(() => {
      media.matches = true
      media.dispatchEvent(new Event('change'))
    })
    expect(view.container.querySelector('video')).toBeNull()
    act(() => {
      media.matches = false
      media.dispatchEvent(new Event('change'))
    })
    expect(view.container.querySelector('video')).not.toBeNull()
    view.rerender(<OverviewCompanion {...props} profile="other" status="working" />)
    expect(view.container.querySelector('video')).toBeNull()
  } finally {
    view.unmount()
    vi.unstubAllGlobals()
  }
})

it('follows live activity, never stale tool results, and gives attention priority', () => {
  expect(companionPose('working', ['web_search'], false)).toBe('research')
  expect(companionPose('working', ['terminal'], false)).toBe('coding')
  expect(companionPose('working', ['computer_use'], false)).toBe('computer')
  expect(companionPose('working', ['web_search', 'terminal'], false)).toBe('multi')
  expect(companionPose('needs-you', ['terminal'], false)).toBe('waiting')
  expect(companionPose('ready', ['web_search'], false)).toBe('idle')
  expect(companionPose('ready', [], true)).toBe('listening')
  expect(companionPose('offline', [], true)).toBe('sleep')
  expect(companionPose('thinking', [], false)).toBe('thinking')
  expect(companionPose('background', [], false)).toBe('multi')
})
