import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * Perf regression guard for #95595: switching to a warm session remounts the
 * incoming transcript, and every mounted code block used to re-tokenize from
 * scratch on the main thread. The content-keyed cache must make a remount of
 * an unchanged block a cache hit — ZERO highlighter calls.
 */
import CachedShikiBlock from '@/components/chat/shiki-block'
import { highlightCache } from '@/components/chat/shiki-highlight-cache'

import { highlight, StubShikiWorker } from './shiki-worker.stub'

const TS_BLOCK = { language: 'typescript', code: 'const answer: number = 42\n' }

async function waitForHighlighted(): Promise<void> {
  await screen.findByTestId('shiki-container', undefined, { timeout: 2_000 })
}

beforeEach(() => {
  vi.stubGlobal('Worker', StubShikiWorker)
  highlight.mockClear()
  highlightCache.clear()
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('CachedShikiBlock (warm-switch perf guard)', () => {
  it('never requests a grammar for unlabelled or plain-text blocks', async () => {
    vi.useFakeTimers()
    const { container } = render(<CachedShikiBlock code="line <one>" language="text" />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    expect(container.querySelector('pre code')?.textContent).toBe('line <one>')
    expect(highlight).not.toHaveBeenCalled()
  })

  it('keeps escaped code visible while a cache miss waits for highlighting', () => {
    const code = '<script>not executable</script>\nconst two = 2\n'
    const { container } = render(<CachedShikiBlock code={code} language="typescript" />)
    expect(container.querySelector('pre code')?.textContent).toBe(code)
    expect(container.querySelector('script')).toBeNull()
    expect(highlight).not.toHaveBeenCalled()
  })

  it('renders one colored .line per source line inside pre.shiki', async () => {
    const code = 'const a = 1\n<b>x</b>'
    render(<CachedShikiBlock code={code} language="typescript" />)
    await waitForHighlighted()

    const container = screen.getByTestId('shiki-container')
    const lines = container.querySelectorAll('pre.shiki > code > span.line')

    expect(lines).toHaveLength(2)
    expect(container.querySelector('pre code')?.textContent).toBe(code)
    expect(container.querySelector('b')).toBeNull()
    expect(container.innerHTML).toContain('light-dark(')
  })

  it('renders an unknown language as plain text instead of failing', async () => {
    render(<CachedShikiBlock code="anything at all" language="not-a-language" />)
    await waitForHighlighted()

    expect(screen.getByTestId('shiki-container').querySelector('pre.shiki code')?.textContent).toBe('anything at all')
  })

  it('highlights on first mount and reuses the cached HTML on remount', async () => {
    const { unmount } = render(<CachedShikiBlock {...TS_BLOCK} />)
    await waitForHighlighted()

    expect(highlight).toHaveBeenCalledTimes(1)
    const highlighted = screen.getByTestId('shiki-container')
    expect(highlighted.textContent).toBe(TS_BLOCK.code)
    expect(highlighted.innerHTML).toContain('light-dark(')

    // Warm session switch: the row unmounts and the SAME block mounts again.
    unmount()
    render(<CachedShikiBlock {...TS_BLOCK} />)
    await waitForHighlighted()

    // The guard: remounting an unchanged block must NOT re-tokenize.
    expect(highlight).toHaveBeenCalledTimes(1)
  })

  it('replaces old markup immediately and ignores a late reply for a superseded block', async () => {
    const { container, rerender } = render(<CachedShikiBlock {...TS_BLOCK} />)
    await waitForHighlighted()
    const delayed = Promise.withResolvers<string>()
    highlight.mockReturnValueOnce(delayed.promise)

    rerender(<CachedShikiBlock code="let second = 2" language="typescript" />)
    expect(container.textContent).toBe('let second = 2')
    await waitFor(() => expect(highlight).toHaveBeenCalledTimes(2))

    rerender(<CachedShikiBlock code="let third = 3" language="typescript" />)
    await waitForHighlighted()
    await act(async () => delayed.resolve('<pre>stale result</pre>'))
    expect(container.textContent).toBe('let third = 3')
  })

  it('re-highlights a block whose code changed (cache miss)', async () => {
    const { unmount } = render(<CachedShikiBlock {...TS_BLOCK} />)
    await waitForHighlighted()

    unmount()
    render(<CachedShikiBlock code="const other = true\n" language="typescript" />)
    await waitForHighlighted()

    expect(highlight).toHaveBeenCalledTimes(2)
  })

  it('shares a cold highlight across duplicate fences, even when one goes away', async () => {
    const delayed = Promise.withResolvers<string>()
    highlight.mockReturnValueOnce(delayed.promise)
    vi.useFakeTimers()
    const first = render(<CachedShikiBlock {...TS_BLOCK} />)
    const second = render(<CachedShikiBlock {...TS_BLOCK} />)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(500)
    })
    vi.useRealTimers()
    first.unmount()
    await act(async () => delayed.resolve('<pre>shared highlight</pre>'))
    await waitForHighlighted()
    expect(second.container.textContent).toBe('shared highlight')
    expect(highlight).toHaveBeenCalledOnce()
  })

  it('keeps blocks independent: N blocks highlight N times across two mounts', async () => {
    const { unmount } = render(
      <>
        <CachedShikiBlock {...TS_BLOCK} />
        <CachedShikiBlock code="function two(): void {}\n" language="typescript" />
      </>
    )

    await waitFor(() => expect(screen.getAllByTestId('shiki-container')).toHaveLength(2))

    expect(highlight).toHaveBeenCalledTimes(2)

    unmount()
    render(
      <>
        <CachedShikiBlock {...TS_BLOCK} />
        <CachedShikiBlock code="function two(): void {}\n" language="typescript" />
      </>
    )
    await screen.findAllByTestId('shiki-container', undefined, { timeout: 2_000 })

    // Two mounts of the same two blocks: exactly two tokenizations total.
    expect(highlight).toHaveBeenCalledTimes(2)
  })

  it('does not cache a failed highlight, so a retry can succeed', async () => {
    highlight.mockResolvedValueOnce(null)

    const { unmount } = render(<CachedShikiBlock {...TS_BLOCK} />)
    await waitFor(() => expect(highlight).toHaveBeenCalledTimes(1))

    // The failure degrades to escaped plain text (and is NOT cached).
    expect(screen.getByText(/const answer/).textContent).toBe(TS_BLOCK.code)
    expect(highlightCache.size).toBe(0)

    unmount()
    render(<CachedShikiBlock {...TS_BLOCK} />)
    await waitForHighlighted()

    // Second mount tries the highlighter again instead of serving stale HTML.
    expect(highlight).toHaveBeenCalledTimes(2)
  })
})
