// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { hiddenPaneProps } from '@/components/pane-shell/pane-visibility'
import { clearClarifyRequest, setClarifyRequest } from '@/store/clarify'
import { clearAllPrompts, setApprovalRequest } from '@/store/prompts'
import { $deviceConsents, parkDeviceConsent } from '@/store/user-device'

import { usePendingInteractionSections } from './pending-interactions'

function Harness({ sessionId }: { sessionId: null | string }) {
  const sections = usePendingInteractionSections(sessionId)

  return (
    <div>
      {sections.map(section => (
        <div key={section.key}>{section.node}</div>
      ))}
    </div>
  )
}

afterEach(() => {
  cleanup()
  clearAllPrompts()
  $deviceConsents.set([])
  clearClarifyRequest('clr-1', 'sess-1')
})

describe('usePendingInteractionSections', () => {
  it.each(['command', 'device'])('reviews only the visible session’s %s stack without focusing Allow', kind => {
    const sessionId = 'sess-1'
    if (kind === 'command') {
      setApprovalRequest({ sessionId, command: 'pwd', description: 'Read', requestId: 'cmd' })
    } else {
      parkDeviceConsent({
        sessionId,
        agent: {},
        requestId: 'device',
        tool: 'terminal',
        summary: 'Inspect device',
        detail: '',
        toolCallId: null
      })
    }
    const wrong = vi.fn()
    const right = vi.fn()
    const stack = (id: string, scroll: () => void) => (
      <section
        data-approval-stack=""
        data-session-id={id}
        data-slot="tool-approval-stack"
        ref={node => {
          if (node) {
            node.scrollIntoView = scroll
          }
        }}
        tabIndex={-1}
      >
        <button data-approval-run="" type="button">
          Allow
        </button>
      </section>
    )
    render(
      <>
        <div {...hiddenPaneProps(true)}>{stack(sessionId, wrong)}</div>
        {stack('sibling', wrong)}
        {stack(sessionId, right)}
        <Harness sessionId={sessionId} />
      </>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Review' }))
    expect(wrong).not.toHaveBeenCalled()
    expect(right).toHaveBeenCalledOnce()
    expect(globalThis.document.activeElement?.tagName).toBe('SECTION')
  })

  it('renders nothing when no approval or clarify is waiting', () => {
    const { container } = render(<Harness sessionId="sess-1" />)

    expect(container.querySelector('[data-slot="pending-approval-dock"]')).toBeNull()
    expect(container.querySelector('[data-slot="pending-clarify-dock"]')).toBeNull()
  })

  it('renders docked approval and clarify strips and scrolls to the card on click', () => {
    setApprovalRequest({
      command: 'git push --force',
      description: 'Force push',
      requestId: 'apr-1',
      sessionId: 'sess-1'
    })
    setClarifyRequest({
      questions: [{ choices: ['Yes', 'No'], multiSelect: false, qid: 'q1', question: 'Deploy to staging?' }],
      requestId: 'clr-1',
      sessionId: 'sess-1'
    })

    const doc = globalThis.document
    const inlineCard = doc.createElement('div')
    inlineCard.dataset.slot = 'clarify-inline'
    const scrollIntoView = vi.fn()
    inlineCard.scrollIntoView = scrollIntoView
    doc.body.appendChild(inlineCard)

    render(<Harness sessionId="sess-1" />)

    expect(screen.getByText('Approval needed')).toBeTruthy()
    expect(screen.getByText('git push --force')).toBeTruthy()
    expect(screen.getByText('Awaiting your answer')).toBeTruthy()
    expect(screen.getByText('Deploy to staging?')).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Answer' }))
    expect(scrollIntoView).toHaveBeenCalledTimes(1)

    inlineCard.remove()
  })
})
