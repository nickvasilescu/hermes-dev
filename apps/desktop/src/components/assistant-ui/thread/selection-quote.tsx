'use client'

import './selection-quote.css'

import { type RefObject, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'

import { requestComposerFocus, requestComposerInsert } from '@/app/chat/composer/focus'
import { useComposerScope } from '@/app/chat/composer/scope'
import { usePaneVisible } from '@/components/pane-shell/pane-visibility'
import { Codicon } from '@/components/ui/codicon'
import { notifyError } from '@/store/notifications'

const MIN_SELECTION_CHARS = 3
const MAX_QUOTE_CHARS = 1_200
const PILL_OFFSET_PX = 8
const VIEWPORT_MARGIN_PX = 96
const FLIP_BELOW_Y_PX = 56
const INTERACTIVE_ANCESTOR_SELECTOR = 'input, textarea, [contenteditable="true"], button, [data-slot="aui_msg-footer"]'
const QUOTE_CONTAINER_SELECTOR = '[data-slot="aui_assistant-message-root"], [data-slot="aui_plan-card"]'

export interface SelectionQuoteAnchor {
  placement: 'above' | 'below'
  planTitle: null | string
  text: string
  x: number
  y: number
}

/** Format highlighted assistant or plan text as a clean markdown blockquote ready for the composer. */
export function formatSelectionQuote(rawText: string, planTitle?: null | string): string {
  const normalized = rawText.replace(/\r\n?/g, '\n').trim()

  if (!normalized) {
    return ''
  }

  const clipped =
    normalized.length > MAX_QUOTE_CHARS ? `${normalized.slice(0, MAX_QUOTE_CHARS).trimEnd()}…` : normalized
  const quoted = clipped
    .split('\n')
    .map(line => (line.trim() ? `> ${line}` : '>'))
    .join('\n')

  if (planTitle?.trim()) {
    return `> **Plan — ${planTitle.trim()}**\n>\n${quoted}`
  }

  return quoted
}

function closestElement(node: Node | null): Element | null {
  if (!node) {
    return null
  }

  return node.nodeType === 1 ? (node as Element) : node.parentElement
}

/** Resolve a non-collapsed text selection inside an assistant message or Plan card within `viewport`. */
export function resolveAssistantSelection(
  selection: Selection | null,
  viewport: HTMLElement | null
): SelectionQuoteAnchor | null {
  if (!selection || !viewport || selection.isCollapsed || selection.rangeCount === 0) {
    return null
  }

  const text = selection.toString().trim()

  if (text.length < MIN_SELECTION_CHARS) {
    return null
  }

  const anchorEl = closestElement(selection.anchorNode)
  const focusEl = closestElement(selection.focusNode)

  if (!anchorEl || !focusEl || !viewport.contains(anchorEl) || !viewport.contains(focusEl)) {
    return null
  }

  if (anchorEl.closest(INTERACTIVE_ANCESTOR_SELECTOR) || focusEl.closest(INTERACTIVE_ANCESTOR_SELECTOR)) {
    return null
  }

  const container = anchorEl.closest(QUOTE_CONTAINER_SELECTOR)

  if (!container || focusEl.closest(QUOTE_CONTAINER_SELECTOR) !== container) {
    return null
  }

  const rect = selection.getRangeAt(0).getBoundingClientRect()

  if (rect.width === 0 && rect.height === 0) {
    return null
  }

  const planCard = anchorEl.closest('[data-slot="aui_plan-card"]')
  const planTitle = planCard?.querySelector('h3')?.textContent?.trim() || null
  const winWidth = typeof window === 'undefined' ? 1024 : window.innerWidth
  const x = Math.min(
    Math.max(rect.left + rect.width / 2, VIEWPORT_MARGIN_PX),
    Math.max(VIEWPORT_MARGIN_PX, winWidth - VIEWPORT_MARGIN_PX)
  )
  const below = rect.top < FLIP_BELOW_Y_PX

  return {
    placement: below ? 'below' : 'above',
    planTitle,
    text,
    x,
    y: below ? rect.bottom + PILL_OFFSET_PX : rect.top - PILL_OFFSET_PX
  }
}

/**
 * Floating "Quote & reply" pill that appears when the user highlights text inside an assistant
 * reply or Plan card (after T3's AssistantCitationSource). One mounted observer per visible
 * thread; zero idle DOM and zero work in hidden tabs.
 */
export function SelectionQuotePopover({
  enabled,
  viewportRef
}: {
  enabled?: boolean
  viewportRef: RefObject<HTMLElement | null>
}) {
  const paneVisible = usePaneVisible()
  const active = enabled ?? paneVisible
  const composerScope = useComposerScope()
  const [anchor, setAnchor] = useState<SelectionQuoteAnchor | null>(null)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!active || typeof globalThis.document === 'undefined') {
      setAnchor(null)

      return
    }

    const doc = globalThis.document
    const viewport = viewportRef.current

    const sync = () => {
      const next = resolveAssistantSelection(doc.getSelection(), viewportRef.current)
      setAnchor(next)

      if (!next) {
        setCopied(false)
      }
    }

    const clearOnSelectionCollapse = () => {
      const sel = doc.getSelection()

      if (!sel || sel.isCollapsed) {
        setAnchor(null)
        setCopied(false)
      }
    }

    const onScroll = () => setAnchor(null)
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setAnchor(null)
      }
    }

    doc.addEventListener('mouseup', sync)
    doc.addEventListener('keyup', sync)
    doc.addEventListener('selectionchange', clearOnSelectionCollapse)
    doc.addEventListener('keydown', onKeyDown)
    viewport?.addEventListener('scroll', onScroll, { capture: true, passive: true })

    return () => {
      doc.removeEventListener('mouseup', sync)
      doc.removeEventListener('keyup', sync)
      doc.removeEventListener('selectionchange', clearOnSelectionCollapse)
      doc.removeEventListener('keydown', onKeyDown)
      viewport?.removeEventListener('scroll', onScroll, true)
    }
  }, [active, viewportRef])

  if (!anchor || typeof globalThis.document === 'undefined') {
    return null
  }

  const quoteToComposer = () => {
    const formatted = formatSelectionQuote(anchor.text, anchor.planTitle)

    if (!formatted) {
      return
    }

    requestComposerInsert(formatted, { mode: 'block', target: composerScope.target })
    requestComposerFocus(composerScope.target)
    globalThis.document.getSelection()?.removeAllRanges()
    setAnchor(null)
  }

  const copySelection = () => {
    void navigator.clipboard?.writeText(anchor.text).then(
      () => {
        setCopied(true)
        window.setTimeout(() => setAnchor(null), 700)
      },
      err => notifyError(err, 'Could not copy selection')
    )
  }

  return createPortal(
    <div
      className="selection-quote-pill"
      data-placement={anchor.placement}
      data-slot="selection-quote-popover"
      onMouseDown={event => event.preventDefault()}
      role="toolbar"
      style={{ left: `${anchor.x}px`, top: `${anchor.y}px` }}
    >
      <button className="selection-quote-btn" onClick={quoteToComposer} type="button">
        <Codicon name="quote" size="0.75rem" />
        <span>{anchor.planTitle ? 'Comment on plan' : 'Quote & reply'}</span>
      </button>
      <span aria-hidden className="selection-quote-divider" />
      <button
        aria-label="Copy selection"
        className="selection-quote-btn"
        data-kind="icon"
        onClick={copySelection}
        type="button"
      >
        <Codicon name={copied ? 'check' : 'copy'} size="0.75rem" />
      </button>
    </div>,
    globalThis.document.body
  )
}
