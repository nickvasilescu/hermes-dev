import { afterEach, expect, it, vi } from 'vitest'

import { SHIKI_THEME } from './shiki-config'
import { StubShikiWorker } from './shiki-worker.stub'

const INPUT = {
  format: 'html' as const,
  code: 'const value = 42 // comment',
  language: 'ts',
  theme: SHIKI_THEME
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.resetModules()
})

it('leaves plain code on a blocked worker launch and retries on the next request', async () => {
  const { requestHighlight } = await import('./shiki-worker-client')
  vi.stubGlobal('Worker', undefined)
  expect(await requestHighlight(INPUT)).toBeNull()

  vi.stubGlobal('Worker', StubShikiWorker)
  const result = await requestHighlight(INPUT)
  expect(result).toContain('light-dark(')
  expect(result).toContain('#59636e')
})

it.each(['onerror', 'onmessageerror', 'timeout', 'postMessage'] as const)(
  'drops a failed worker and releases every waiting block on %s',
  async failure => {
    const { requestHighlight } = await import('./shiki-worker-client')
    const terminate = vi.fn()
    const transport = {
      onerror: undefined as (() => void) | undefined,
      onmessageerror: undefined as (() => void) | undefined,
      postMessage() {
        if (failure === 'postMessage') {
          throw new Error('worker stopped')
        }
      },
      terminate
    }

    vi.useFakeTimers()
    vi.stubGlobal(
      'Worker',
      class {
        constructor() {
          return transport
        }
      }
    )
    const first = requestHighlight(INPUT)
    const next = failure === 'postMessage' ? null : requestHighlight({ ...INPUT, code: 'const two = 2' })

    if (failure === 'onerror' || failure === 'onmessageerror') {
      transport[failure]?.()
    } else if (failure === 'timeout') {
      vi.advanceTimersByTime(60_000)
    }

    expect(terminate).toHaveBeenCalledOnce()
    expect(await Promise.all([first, next])).toEqual([null, null])
    vi.useRealTimers()
    vi.stubGlobal('Worker', StubShikiWorker)
    expect(await requestHighlight(INPUT)).toContain('light-dark(')
  }
)
