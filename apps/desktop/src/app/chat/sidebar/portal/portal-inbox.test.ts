import { describe, expect, it } from 'vitest'

import type { SessionInfo } from '@/hermes'

import { botChatItems, inboxCardOwner, liveStatus } from './portal-inbox'

describe('Inbox view', () => {
  it('says what a live chat is doing in place of its age', () => {
    expect(liveStatus('needs-input')).toEqual({ label: 'Needs you', tone: 'attention' })
    expect(liveStatus('interrupted')?.label).toBe('Interrupted')
    expect(liveStatus('working')?.label).toBe('Working')
    expect(liveStatus('delegating')?.label).toBe('Working')
    expect(liveStatus('unread')?.label).toBe('New')
    expect(liveStatus('idle')).toBeNull()
    expect(liveStatus(undefined)).toBeNull()
  })

  it('heads a card with its agent, then the project it works in', () => {
    const chat = (fields: Partial<SessionInfo>) => ({ id: 'x', profile: 'default', ...fields }) as SessionInfo
    const repo = chat({ cwd: '/Users/me/code/acme-web/apps/site', git_repo_root: '/Users/me/code/acme-web' })

    expect(inboxCardOwner(repo, null)).toEqual({ agent: 'Hermes', project: 'acme-web' })
    expect(inboxCardOwner({ ...repo, profile: 'coder' }, null)).toEqual({ agent: 'coder', project: 'acme-web' })
    expect(inboxCardOwner(chat({ cwd: '/Users/me' }), null)).toEqual({ agent: 'Hermes', project: '' })
    expect(inboxCardOwner(repo, 'Acme')).toEqual({ agent: 'Hermes', project: 'Acme' })
  })

  it("lists an agent's Bot Chat as a row the triage store can key", () => {
    const [item] = botChatItems([
      { canonical_session: { id: 'durable', last_active: 42, resolved_id: 'tip', title: 'Bot Chat' }, name: 'default' },
      { name: 'ghosty', ghost: true, canonical_session: { id: 'g' } },
      { name: 'none' }
    ])

    expect(item.id).toBe('tip')
    expect(item.row).toMatchObject({ connection_id: 'local', id: 'tip', last_active: 42, profile: 'default' })
  })
})
