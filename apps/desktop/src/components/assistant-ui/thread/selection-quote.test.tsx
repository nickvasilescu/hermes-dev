// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useRef } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { onComposerInsertRequest } from '@/app/chat/composer/focus'

import { formatSelectionQuote, SelectionQuotePopover } from './selection-quote'

afterEach(() => {
  cleanup()
  globalThis.document.getSelection()?.removeAllRanges()
})

describe('formatSelectionQuote', () => {
  it('formats plain assistant quotes and plan-annotated quotes as markdown blockquotes', () => {
    expect(formatSelectionQuote('Line one\nLine two')).toBe('> Line one\n> Line two')
    expect(formatSelectionQuote('Step 2 needs a lock', 'Ship Indicators')).toBe(
      '> **Plan — Ship Indicators**\n>\n> Step 2 needs a lock'
    )
    expect(formatSelectionQuote('   ')).toBe('')
  })
})

function SelectionHarness({ inPlan = false }: { inPlan?: boolean }) {
  const viewportRef = useRef<HTMLDivElement | null>(null)

  return (
    <div ref={viewportRef}>
      <div data-slot="aui_assistant-message-root">
        {inPlan ? (
          <section data-slot="aui_plan-card">
            <h3>Auth Migration</h3>
            <p data-testid="selectable">Switch session tokens to rotating refresh keys.</p>
          </section>
        ) : (
          <p data-testid="selectable">We should keep per-conversation prompt caching intact.</p>
        )}
      </div>
      <SelectionQuotePopover enabled viewportRef={viewportRef} />
    </div>
  )
}

function selectTextNode(el: HTMLElement) {
  const doc = globalThis.document
  const range = doc.createRange()
  range.selectNodeContents(el)
  range.getBoundingClientRect = () =>
    ({ bottom: 220, height: 20, left: 100, right: 360, top: 200, width: 260, x: 100, y: 200 }) as DOMRect
  const sel = doc.getSelection()!
  sel.removeAllRanges()
  sel.addRange(range)
}

describe('SelectionQuotePopover', () => {
  it('shows Quote & reply pill on assistant highlight and inserts blockquote into composer', async () => {
    const inserted: string[] = []
    const off = onComposerInsertRequest(req => {
      inserted.push(req.text)
    })

    render(<SelectionHarness />)
    selectTextNode(screen.getByTestId('selectable'))
    fireEvent.mouseUp(globalThis.document)

    const quoteBtn = await screen.findByRole('button', { name: 'Quote & reply' })
    fireEvent.click(quoteBtn)

    await waitFor(() => expect(inserted).toEqual(['> We should keep per-conversation prompt caching intact.']))

    off()
  })

  it('labels quotes inside a Plan card as Comment on plan and tags the plan title', async () => {
    const inserted: string[] = []
    const off = onComposerInsertRequest(req => {
      inserted.push(req.text)
    })

    render(<SelectionHarness inPlan />)
    selectTextNode(screen.getByTestId('selectable'))
    fireEvent.mouseUp(globalThis.document)

    const commentBtn = await screen.findByRole('button', { name: 'Comment on plan' })
    fireEvent.click(commentBtn)

    await waitFor(() =>
      expect(inserted).toEqual(['> **Plan — Auth Migration**\n>\n> Switch session tokens to rotating refresh keys.'])
    )

    off()
  })
})
