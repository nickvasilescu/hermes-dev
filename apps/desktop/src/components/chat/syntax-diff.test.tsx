import { cleanup, render, waitFor } from '@testing-library/react'
import { useLayoutEffect, useRef } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { type DiffLine, FileDiffPanel } from './diff-lines'
import { highlightCache } from './shiki-highlight-cache'
import { highlight, StubShikiWorker } from './shiki-worker.stub'
import SyntaxDiff from './syntax-diff'

beforeEach(() => {
  vi.stubGlobal('Worker', StubShikiWorker)
  vi.stubGlobal('IntersectionObserver', undefined)
  highlightCache.clear()
  highlight.mockClear()
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

const LINES: DiffLine[] = [
  { kind: 'remove', text: 'const a = 1' },
  { kind: 'add', text: 'const a = 2' },
  { kind: 'context', text: '' }
]

describe('SyntaxDiff', () => {
  it('highlights inline edits in the worker with independent row tints for identical code', async () => {
    const { container, rerender } = render(<FileDiffPanel diff="-const x = 1" path="file.ts" />)
    expect(container.textContent).toContain('const x = 1')
    await waitFor(() => expect(container.querySelector('.shiki code > span')?.className).toContain('diff-remove'), {
      timeout: 2000
    })
    expect(highlight).toHaveBeenCalledOnce()

    rerender(<FileDiffPanel diff="+const x = 1" path="file.ts" />)
    await waitFor(() => expect(container.querySelector('.shiki code > span')?.className).toContain('diff-add'))
    expect(highlight).toHaveBeenCalledTimes(2)
  })

  it('renders one tinted, highlighted .line per diff row', async () => {
    const { container } = render(<SyntaxDiff language="typescript" lines={LINES} />)
    await waitFor(() => expect(container.querySelector('pre.shiki > code > span.line')).not.toBeNull())
    const rows = container.querySelectorAll('pre.shiki > code > span.line')

    expect(rows).toHaveLength(3)
    expect(rows[0].className).toContain('bg-(--ui-diff-remove-background)')
    expect(rows[1].className).toContain('bg-(--ui-diff-add-background)')
    expect(rows[2].childNodes).toHaveLength(0)
    expect(rows[1].textContent).toBe('const a = 2')
    expect((rows[1].firstElementChild as HTMLElement).style.color).toContain('light-dark(')
  })
})

describe('FileDiffPanel windowed rows', () => {
  it('requests tokens from the same worker when the diff owns windowed rows', async () => {
    const { container } = render(<FileDiffPanel diff="+const x = 1" path="file.ts" virtualized />)
    await waitFor(() => expect(container.querySelector('span[style*="color"]')?.textContent?.trim()).toBe('const'), {
      timeout: 2000
    })
    expect(highlight).toHaveBeenCalledOnce()
    expect(container.textContent).toContain('const x = 1')
  })

  it('colors tokens in the file language once the highlighter loads', async () => {
    const diff = '@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 2\n'
    const { container } = render(<FileDiffPanel diff={diff} path="file.ts" showLineNumbers />)

    await waitFor(() => expect(container.querySelector('span[style*="color"]')).not.toBeNull())
    expect(container.textContent).toContain('const a = 2')
  })

  it('never commits the previous diff tokens onto new diff text', async () => {
    const commits: string[] = []

    // Reads the DOM each commit, before passive effects run: what a
    // non-urgent render would paint.
    function Snapshot({ diff }: { diff: string }) {
      const box = useRef<HTMLDivElement>(null)

      useLayoutEffect(() => {
        commits.push(box.current?.textContent ?? '')
      })

      return (
        <div ref={box}>
          <FileDiffPanel diff={diff} path="file.ts" showLineNumbers />
        </div>
      )
    }

    const before = '@@ -1,1 +1,1 @@\n-const a = 1\n+const a = 2\n'
    const after = '@@ -1,1 +1,1 @@\n-let zeta = 8\n+let zeta = 9\n'
    const { container, rerender } = render(<Snapshot diff={before} />)

    await waitFor(() => expect(container.querySelector('span[style*="color"]')).not.toBeNull())
    commits.length = 0
    rerender(<Snapshot diff={after} />)
    await waitFor(() => expect(container.querySelector('span[style*="color"]')).not.toBeNull())

    expect(commits.length).toBeGreaterThan(0)
    expect(commits.filter(text => text.includes('const a'))).toEqual([])
    expect(container.textContent).toContain('let zeta = 9')
  })
})
