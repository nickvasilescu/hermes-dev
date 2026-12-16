// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'

import { $freshDraftKey, clearSessionDraft, stashSessionDraft, takeSessionDraft } from '@/store/composer'
import { $draftCardMeta } from '@/store/draft-cards'
import { requestStartDraftSession } from '@/store/projects'

import { discardDraft, reopenDraft } from './portal-inbox-drafts'

vi.mock('@/store/projects', () => ({ requestStartDraftSession: vi.fn() }))

const owner = { connectionId: 'local', profile: 'coder' }

describe('opening and discarding a draft card', () => {
  afterEach(() => {
    clearSessionDraft('__new__:old')
    clearSessionDraft('__new__:next')
    $draftCardMeta.set({})
    vi.mocked(requestStartDraftSession).mockClear()
  })

  it("starts the same new chat again, and the words follow it to the new chat's key", () => {
    stashSessionDraft('__new__:old', 'plan the release notes', [])
    $draftCardMeta.set({ '__new__:old': { createdAt: 1, cwd: '/repo', owner } })

    reopenDraft({ key: '__new__:old', meta: $draftCardMeta.get()['__new__:old'], open: false, title: 'plan' })
    expect(requestStartDraftSession).toHaveBeenCalledWith('/repo', owner)

    // The new-chat path gives the draft a fresh key; the composer reads it after this.
    $freshDraftKey.set('__new__:next')

    expect(takeSessionDraft('__new__:next').text).toBe('plan the release notes')
    expect(takeSessionDraft('__new__:old').text).toBe('')
    expect(Object.keys($draftCardMeta.get())).toEqual(['__new__:next'])
  })

  it('× throws the words away', () => {
    stashSessionDraft('__new__:old', 'never mind', [])

    discardDraft({ key: '__new__:old', meta: undefined, open: false, title: 'never mind' })

    expect(takeSessionDraft('__new__:old').text).toBe('')
  })
})
