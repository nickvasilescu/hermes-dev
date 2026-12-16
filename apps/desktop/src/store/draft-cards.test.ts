// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest'

import {
  $draftCardMeta,
  type DraftCardMeta,
  listDraftCards,
  moveDraftCard,
  noteDraftCard,
  pruneDraftCards
} from './draft-cards'

const owner = { connectionId: 'local', profile: 'default' }
const meta = (createdAt: number): DraftCardMeta => ({ createdAt, cwd: null, owner })
const savedAt = () => undefined

describe('Inbox draft cards (after T3 draft rows)', () => {
  afterEach(() => $draftCardMeta.set({}))

  it('lists unsent new chats with words, newest first, and never a stored chat', () => {
    const cards = listDraftCards({
      meta: { '__new__:a': meta(1), '__new__:b': meta(2) },
      openKey: null,
      openListed: false,
      savedAt,
      titles: { '__new__:a': 'older', '__new__:b': 'newer', '__new__:blank': '', 'local-123': 'a stored chat' }
    })

    expect(cards.map(card => card.title)).toEqual(['newer', 'older'])
  })

  it("freezes the open draft's card: a blank new chat gets none while you type, a reopened one keeps it", () => {
    const titles = { '__new__:open': 'typing…' }

    expect(listDraftCards({ meta: {}, openKey: '__new__:open', openListed: false, savedAt, titles })).toEqual([])

    const reopened = listDraftCards({ meta: {}, openKey: '__new__:open', openListed: true, savedAt, titles: {} })
    expect(reopened).toEqual([{ key: '__new__:open', meta: undefined, open: true, title: '' }])
  })

  it('remembers who and where, keeps when it began, and follows a reopen to its new key', () => {
    noteDraftCard('__new__:a', owner, '/repo', 10)
    noteDraftCard('__new__:a', { ...owner, profile: 'coder' }, '/repo', 20)
    expect($draftCardMeta.get()['__new__:a']).toEqual({
      createdAt: 10,
      cwd: '/repo',
      owner: { ...owner, profile: 'coder' }
    })

    moveDraftCard('__new__:a', '__new__:b')
    expect(Object.keys($draftCardMeta.get())).toEqual(['__new__:b'])

    pruneDraftCards({}, null)
    expect($draftCardMeta.get()).toEqual({})
  })
})
