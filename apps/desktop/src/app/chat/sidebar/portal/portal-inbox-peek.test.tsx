// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { ComponentProps } from 'react'
import { afterEach, expect, it } from 'vitest'

import { RootTooltipProvider } from '@/components/ui/tooltip'
import type { DesktopConnectionsRegistry } from '@/global'
import type { SessionInfo } from '@/types/hermes'

import { PortalInboxList } from './portal-inbox'
import { inboxPeekLines } from './portal-inbox-peek'

afterEach(cleanup)

const registry = {
  connections: [
    { id: 'local', kind: 'local', label: 'Studio Mac', tokenPreview: null, tokenSet: false },
    { id: 'lab', kind: 'ssh', label: 'Homelab', tokenPreview: null, tokenSet: false }
  ],
  primary: 'local',
  secureTokenStorage: true,
  version: 1
} as DesktopConnectionsRegistry

const sources = { folders: {}, registry, renamed: {} }

it('names the agent, project and branch, machine and model of a worktree chat', () => {
  const lines = inboxPeekLines(
    {
      connection_id: 'lab',
      cwd: '/Users/me/code/acme-web/.worktrees/login',
      git_branch: 'feat/login',
      git_repo_root: '/Users/me/code/acme-web',
      model: 'anthropic/claude-sonnet-4-20250514',
      profile: 'default'
    },
    sources
  )

  expect(lines.project).toBe('acme-web')
  expect(lines.branch).toBe('feat/login')
  expect(lines.machine).toEqual({ label: 'Homelab', remote: true })
  expect(lines.model).not.toBe('')
})

it('drops the project and model lines a plain-folder chat has nothing for, and reads its machine off the primary', () => {
  const lines = inboxPeekLines({ cwd: '/Users/me', model: null, profile: 'default' }, sources)

  expect(lines.project).toBe('')
  expect(lines.branch).toBe('')
  expect(lines.model).toBe('')
  expect(lines.machine).toEqual({ label: 'Studio Mac', remote: false })
})

type ListProps = ComponentProps<typeof PortalInboxList>['listProps']

function Inbox() {
  const row = {
    cwd: '/Users/me/code/acme-web',
    git_repo_root: '/Users/me/code/acme-web',
    id: 'chat-a',
    last_active: 1_700_000_000,
    model: 'gpt-5',
    profile: 'default',
    source: 'desktop',
    started_at: 1_700_000_000,
    title: 'Fix login'
  } as SessionInfo

  const listProps = {
    activeSessionId: null,
    onResumeSession: () => undefined,
    pinnedIds: new Set<string>()
  } as unknown as ListProps

  return (
    <RootTooltipProvider>
      <PortalInboxList listProps={listProps} pinned={[]} rows={[row]} searching={false} settled={[]} snoozed={[]} />
    </RootTooltipProvider>
  )
}

// The peek portals out of the list, so both are looked up from the document root.
const card = (root: HTMLElement) => root.querySelector<HTMLElement>('.portal-inbox-card')!
const peek = (root: HTMLElement) => root.querySelector('[data-slot="inbox-peek"]')

it('peeks after the pointer rests on a card, and a press puts it away until the pointer comes back', async () => {
  const { baseElement: root } = render(<Inbox />)

  fireEvent.pointerEnter(card(root), { pointerType: 'mouse' })
  expect(
    await screen.findByText('acme-web', { selector: '[data-slot="inbox-peek"] span' }, { timeout: 2000 })
  ).toBeTruthy()
  expect(peek(root)?.textContent).toContain('Fix login')

  fireEvent.pointerDown(card(root), { pointerType: 'mouse' })
  await act(() => new Promise(resolve => setTimeout(resolve, 50)))
  expect(peek(root)).toBeNull()

  // The focus a click leaves behind must not bring it back while the pointer is still there.
  fireEvent.focus(card(root))
  await act(() => new Promise(resolve => setTimeout(resolve, 800)))
  expect(peek(root)).toBeNull()
})

it('a right-click opens the chat menu without the peek, even after the hover delay runs out', async () => {
  const { baseElement: root } = render(<Inbox />)

  fireEvent.pointerEnter(card(root), { pointerType: 'mouse' })
  fireEvent.contextMenu(card(root))
  await act(() => new Promise(resolve => setTimeout(resolve, 800)))

  expect(root.querySelector('[role="menu"]')).not.toBeNull()
  expect(peek(root)).toBeNull()
})
