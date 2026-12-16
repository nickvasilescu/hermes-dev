// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/hermes'

import { findInChat } from './find-in-chat'
import { regenerateChatTitle } from './regenerate-chat-title'
import { SessionContextMenu } from './session-actions-menu'
import { sessionMenuExtras } from './session-menu-extras'
import type { SessionTriageControls } from './session-row-triage'

vi.mock('./find-in-chat', () => ({ findInChat: vi.fn() }))
vi.mock('./regenerate-chat-title', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  regenerateChatTitle: vi.fn(() => Promise.resolve(null))
}))

afterEach(() => {
  cleanup()
  vi.mocked(findInChat).mockClear()
  vi.mocked(regenerateChatTitle).mockClear()
})

const row = (extra: Partial<SessionInfo> = {}) =>
  ({
    connection_id: 'local',
    cwd: '/Users/me/code/acme-web',
    git_branch: 'feat/dark-mode',
    id: 'chat-1',
    last_active: 1,
    message_count: 4,
    profile: 'default',
    started_at: 1,
    title: 'Dark mode',
    ...extra
  }) as SessionInfo

function controls(): SessionTriageControls {
  return {
    settle: vi.fn(),
    snooze: vi.fn(),
    snoozedUntilOf: () => undefined,
    stateOf: () => null,
    unsettle: vi.fn(),
    unsnooze: vi.fn()
  }
}

function renderRow(chat: SessionInfo, dot?: string, triage = controls(), open?: () => void) {
  render(
    <SessionContextMenu
      onArchive={vi.fn()}
      onDelete={vi.fn()}
      onToggleUnread={vi.fn()}
      sessionId={chat.id}
      title="Dark mode"
      {...sessionMenuExtras({ dot, open, row: chat, triage })}
    >
      <button type="button">Chat row</button>
    </SessionContextMenu>
  )

  return screen.getByRole('button', { name: 'Chat row' })
}

function openMenu(chat: SessionInfo, dot?: string, triage = controls(), open?: () => void) {
  fireEvent.contextMenu(renderRow(chat, dot, triage, open))

  return triage
}

const items = () => screen.getAllByRole('menuitem').map(item => item.textContent?.trim() ?? '')

describe('chat menu extras (redesigned sidebar)', () => {
  it('leads with Settle and Snooze, and Settle settles the chat', () => {
    const triage = openMenu(row())

    expect(items().slice(0, 2)).toEqual(['Settle', 'Snooze'])

    fireEvent.click(screen.getByRole('menuitem', { name: 'Settle' }))

    expect(triage.settle).toHaveBeenCalledWith(expect.objectContaining({ id: 'chat-1' }))
  })

  it('offers Copy, New chat on the branch and Continue with', () => {
    openMenu(row())

    expect(items()).toEqual(expect.arrayContaining(['Copy', 'New chat on feat/dark-mode', 'Continue with']))
  })

  it('a running chat holds Mark as unread and Archive', () => {
    openMenu(row(), 'working')

    expect(items().some(label => /unread/i.test(label))).toBe(false)
    expect(screen.getByRole('menuitem', { name: /archive/i }).getAttribute('aria-disabled')).toBe('true')
  })

  it('a finished chat can be marked unread and archived', () => {
    openMenu(row(), 'idle')

    expect(items().some(label => /unread/i.test(label))).toBe(true)
    expect(screen.getByRole('menuitem', { name: /archive/i }).getAttribute('aria-disabled')).toBeNull()
  })

  it('a chat with no reply yet has nothing to mark unread', () => {
    openMenu(row({ message_count: 1 }), 'idle')

    expect(items().some(label => /unread/i.test(label))).toBe(false)
  })

  it('a chat with no branch offers no New chat on a branch', () => {
    openMenu(row({ git_branch: null }))

    expect(items().some(label => label.startsWith('New chat on'))).toBe(false)
  })

  it('leads with Find in chat when the row can open the chat, and it finds in that chat', () => {
    const open = vi.fn()

    openMenu(row(), undefined, controls(), open)

    expect(items().slice(0, 3)).toEqual(['Find in chat', 'Settle', 'Snooze'])

    fireEvent.click(screen.getByRole('menuitem', { name: 'Find in chat' }))

    expect(findInChat).toHaveBeenCalledWith('chat-1', open)
  })

  it('offers Regenerate title right after Rename, for the chat and its current title', () => {
    openMenu(row())

    const labels = items()

    expect(labels[labels.findIndex(label => label.startsWith('Rename')) + 1]).toBe('Regenerate title')

    fireEvent.click(screen.getByRole('menuitem', { name: 'Regenerate title' }))

    expect(regenerateChatTitle).toHaveBeenCalledWith(expect.objectContaining({ id: 'chat-1' }), 'Dark mode')
  })

  it('an empty chat has no title to regenerate', () => {
    openMenu(row({ message_count: 0 }))

    expect(items()).not.toContain('Regenerate title')
  })

  it('offers Auto-settle whether or not the backend keeps the rule', () => {
    openMenu(row({ auto_settle: null }))
    expect(items()).toContain('Auto-settle')
    cleanup()

    openMenu(row())
    expect(items()).toContain('Auto-settle')
  })

  it('Shift+F10 and the Menu key open the menu from the keyboard', () => {
    const trigger = renderRow(row())

    fireEvent.keyDown(trigger, { key: 'F10', shiftKey: true })
    expect(items()).toContain('Settle')
    cleanup()

    fireEvent.keyDown(renderRow(row()), { key: 'ContextMenu' })
    expect(items()).toContain('Settle')
  })

  it('a plain F10 opens nothing', () => {
    fireEvent.keyDown(renderRow(row()), { key: 'F10' })

    expect(screen.queryAllByRole('menuitem')).toHaveLength(0)
  })
})
