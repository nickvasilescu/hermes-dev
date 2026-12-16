// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, expect, it, vi } from 'vitest'

import { RootTooltipProvider } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/types/hermes'

import { PortalInboxList } from './portal-inbox'

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

type ListProps = ComponentProps<typeof PortalInboxList>['listProps']

const chat = (id: string, title: string): SessionInfo =>
  ({
    cwd: '/Users/me/code/acme-web',
    id,
    last_active: 1_700_000_000,
    profile: 'default',
    source: 'desktop',
    started_at: 1_700_000_000,
    title
  }) as SessionInfo

const rows = [chat('chat-a', 'Fix login'), chat('chat-b', 'Ship the billing page')]

function Inbox({ activeSessionId }: { activeSessionId: null | string }) {
  const listProps = {
    activeSessionId,
    onResumeSession: () => undefined,
    pinnedIds: new Set<string>()
  } as unknown as ListProps

  return (
    <RootTooltipProvider>
      <div data-testid="scroller" style={{ overflowY: 'auto' }}>
        <PortalInboxList listProps={listProps} pinned={[]} rows={rows} searching={false} settled={[]} snoozed={[]} />
      </div>
    </RootTooltipProvider>
  )
}

/** jsdom has no layout: a 300px list with the second card 500px down, below the fold. */
function place(scroller: HTMLElement, card: HTMLElement) {
  const rect = (top: number, height: number) => ({ bottom: top + height, height, top }) as DOMRect

  scroller.getBoundingClientRect = () => rect(100, 300)
  card.getBoundingClientRect = () => rect(600 - scroller.scrollTop, 60)
}

const cardTitled = (container: HTMLElement, title: string) =>
  [...container.querySelectorAll<HTMLElement>('.portal-inbox-card')].find(card => card.textContent?.includes(title))!

it('marks only the chat on screen as the current card', () => {
  const { container } = render(<Inbox activeSessionId="chat-b" />)

  expect(cardTitled(container, 'Ship the billing page').getAttribute('aria-current')).toBe('page')
  expect(cardTitled(container, 'Fix login').hasAttribute('aria-current')).toBe(false)
})

it('scrolls the card of a chat opened off screen into view', () => {
  // The reveal waits for the card's first IntersectionObserver delivery (post-layout).
  const deliveries: Array<() => void> = []

  vi.stubGlobal(
    'IntersectionObserver',
    class {
      private live = true
      constructor(private readonly callback: IntersectionObserverCallback) {}
      disconnect() {
        this.live = false
      }
      unobserve() {}
      observe() {
        deliveries.push(() => this.live && this.callback([], this as unknown as IntersectionObserver))
      }
    }
  )

  const view = render(<Inbox activeSessionId="chat-a" />)
  const scroller = view.getByTestId('scroller')
  place(scroller, cardTitled(view.container, 'Ship the billing page'))

  view.rerender(<Inbox activeSessionId="chat-b" />)
  act(() => deliveries.splice(0).forEach(deliver => deliver()))

  // Centred in the list, like a selected Agents-view row (portal-reveal.ts).
  expect(scroller.scrollTop).toBe(380)
})
