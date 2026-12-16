import { describe, expect, it } from 'vitest'

import type { HermesGitWorktree } from '@/global'
import type { SessionInfo } from '@/types/hermes'

import { checkoutBusyMessage, runningChatsInCheckout } from './shared-checkout-guard'

const repo = '/Users/me/code/acme-web'
const tree = (path: string, isMain = false): HermesGitWorktree => ({
  branch: null,
  detached: false,
  isMain,
  locked: false,
  path
})
const trees = [tree(repo, true), tree(`${repo}/.worktrees/hermes-a`)]
const chat = (id: string, cwd: string, connection_id = 'local') =>
  ({ connection_id, cwd, id, title: id }) as SessionInfo

describe('shared checkout guard', () => {
  it('counts a running chat in the checkout or a folder under it', () => {
    const rows = [chat('root', repo), chat('sub', `${repo}/apps/site`)]
    const dots = { root: 'working', sub: 'stalled' } as const

    expect(runningChatsInCheckout(repo, rows, dots, trees, 'local').map(row => row.id)).toEqual(['root', 'sub'])
  })

  it('never counts idle chats, chats in their own worktree, other folders or other connections', () => {
    const rows = [
      chat('idle', repo),
      chat('tree', `${repo}/.worktrees/hermes-a`),
      chat('sibling', `${repo}-docs`),
      chat('vps', repo, 'vps')
    ]
    const dots = { idle: 'idle', sibling: 'working', tree: 'working', vps: 'working' } as const

    expect(runningChatsInCheckout(repo, rows, dots, trees, 'local')).toEqual([])
  })

  it('names what is running', () => {
    expect(checkoutBusyMessage([chat('Fix login', repo)])).toContain('"Fix login" is still running')
    expect(checkoutBusyMessage([chat('A', repo), chat('B', repo), chat('C', repo)])).toContain('"A" and 2 more are')
  })
})
