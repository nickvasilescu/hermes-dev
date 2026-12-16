import { afterEach, describe, expect, it } from 'vitest'

import { $pendingNewChats, beginPendingNewChat, setNewestPendingNewChatPhase } from './pending-new-chats'

const input = (title: string) => ({
  cwd: '/Users/me/code/acme-web',
  draftKey: `__new__:${title}`,
  owner: { connectionId: 'local', profile: 'default' },
  title
})

afterEach(() => $pendingNewChats.set([]))

describe('pending new chats', () => {
  it('lists the newest send first and starts it as starting', () => {
    beginPendingNewChat(input('first'), 1)
    beginPendingNewChat(input('second'), 2)

    expect($pendingNewChats.get().map(chat => [chat.title, chat.phase])).toEqual([
      ['second', 'starting'],
      ['first', 'starting']
    ])
  })

  it('retires only its own card, and retiring twice is harmless', () => {
    const retireFirst = beginPendingNewChat(input('first'))
    beginPendingNewChat(input('second'))

    retireFirst()
    retireFirst()

    expect($pendingNewChats.get().map(chat => chat.title)).toEqual(['second'])
  })

  it('a retire that changes nothing keeps the list identity (no repaint)', () => {
    const retire = beginPendingNewChat(input('only'))
    retire()
    const empty = $pendingNewChats.get()

    retire()

    expect($pendingNewChats.get()).toBe(empty)
  })

  it('a worktree step marks the newest pending chat, and nothing when none is pending', () => {
    setNewestPendingNewChatPhase('worktree')
    expect($pendingNewChats.get()).toEqual([])

    beginPendingNewChat(input('older'))
    beginPendingNewChat(input('newer'))
    setNewestPendingNewChatPhase('worktree')

    expect($pendingNewChats.get().map(chat => [chat.title, chat.phase])).toEqual([
      ['newer', 'worktree'],
      ['older', 'starting']
    ])
  })
})
