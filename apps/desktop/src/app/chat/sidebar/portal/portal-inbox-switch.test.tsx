// @vitest-environment jsdom
import { act, cleanup, fireEvent, render } from '@testing-library/react'
import type { ComponentProps, ReactNode } from 'react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { RootTooltipProvider } from '@/components/ui/tooltip'
import { $projectTree } from '@/store/projects'
import type { SessionInfo } from '@/types/hermes'

import type * as SessionActionsMenu from '../session-actions-menu'

import { PortalInboxList } from './portal-inbox'

const menuRenders: string[] = []

// Each card's row menu stands in for the card's whole subtree (menus, peek, triage, dialogs).
vi.mock('../session-actions-menu', async importOriginal => ({
  ...(await importOriginal<typeof SessionActionsMenu>()),
  SessionContextMenu: ({ children, sessionId }: { children: ReactNode; sessionId: string }) => {
    menuRenders.push(sessionId)

    return children
  }
}))

beforeEach(() => {
  menuRenders.length = 0
})

afterEach(() => {
  cleanup()
  $projectTree.set([])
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

const rows = [
  chat('chat-a', 'Fix login'),
  chat('chat-b', 'Ship the billing page'),
  chat('chat-c', 'Tidy the README'),
  chat('chat-d', 'Bump the SDK')
]

// The sidebar rebuilds the list's props (and its handlers) on every render, as the real one does.
function Inbox({ activeSessionId, onResumeSession }: { activeSessionId: string; onResumeSession: () => void }) {
  const listProps = { activeSessionId, onResumeSession, pinnedIds: new Set<string>() } as unknown as ListProps

  return (
    <RootTooltipProvider>
      <PortalInboxList listProps={listProps} pinned={[]} rows={rows} searching={false} settled={[]} snoozed={[]} />
    </RootTooltipProvider>
  )
}

const cardTitled = (container: HTMLElement, title: string) =>
  [...container.querySelectorAll<HTMLElement>('.portal-inbox-card')].find(card => card.textContent?.includes(title))!

it('repaints only the cards whose selection changes when you switch chats', () => {
  const { rerender } = render(<Inbox activeSessionId="chat-a" onResumeSession={() => undefined} />)

  menuRenders.length = 0
  rerender(<Inbox activeSessionId="chat-b" onResumeSession={() => undefined} />)

  expect([...menuRenders].sort()).toEqual(['chat-a', 'chat-b'])
})

it('opens a chat through the list’s current handler even when its card skipped the switch', () => {
  const first = vi.fn()
  const latest = vi.fn()
  const { container, rerender } = render(<Inbox activeSessionId="chat-a" onResumeSession={first} />)

  rerender(<Inbox activeSessionId="chat-b" onResumeSession={latest} />)
  fireEvent.click(cardTitled(container, 'Tidy the README'))

  expect(first).not.toHaveBeenCalled()
  expect(latest).toHaveBeenCalledWith('chat-c', expect.objectContaining({ id: 'chat-c' }))
})

it('names a card’s project once the project tree lands, and ignores tree churn that keeps the name', () => {
  const { container } = render(<Inbox activeSessionId="chat-a" onResumeSession={() => undefined} />)
  const owner = () => cardTitled(container, 'Fix login').querySelector('.portal-inbox-agent')?.textContent
  const project = (sessionCount: number) => ({
    id: 'acme',
    label: 'Acme',
    path: '/Users/me/code/acme-web',
    repos: [],
    sessionCount
  })

  expect(owner()).toBe('Hermes')

  act(() => $projectTree.set([project(4)]))
  expect(owner()).toBe('Hermes/Acme')

  menuRenders.length = 0
  act(() => $projectTree.set([project(5)]))
  expect(menuRenders).toEqual([])
})
