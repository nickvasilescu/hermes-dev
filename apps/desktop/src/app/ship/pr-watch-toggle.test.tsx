// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { $sessions } from '@/store/session'
import { setPrLinkRequestForTests, setPrWatching } from '@/store/session-pr-links'
import type { SessionInfo } from '@/types/hermes'

import { PrWatchToggle } from './pr-watch-toggle'

const URL = 'https://github.com/owner/repo/pull/12'
const PR = { number: 12, state: 'open', url: URL } as const

function chat(fields: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 's1',
    message_count: 1,
    preview: null,
    source: 'gui',
    started_at: 1,
    title: 't',
    ...fields
  } as SessionInfo
}

const link = (watching: boolean) => ({
  number: 12,
  repo: 'owner/repo',
  source: 'ship' as const,
  state: 'open' as const,
  url: URL,
  watching
})

afterEach(() => {
  cleanup()
  setPrLinkRequestForTests(null)
  $sessions.set([])
})

describe('PrWatchToggle', () => {
  it('does not copy a Local PR onto a Cloud row owned by a different profile with the same id', async () => {
    const local = chat({ linked_prs: [], profile: 'default' })
    const cloud = chat({ cloud_workspace: true, linked_prs: [], profile: 'other' })
    $sessions.set([local, cloud])
    setPrLinkRequestForTests(async () => ({ linked_prs: [link(true)] }))
    await setPrWatching(local, link(false), true)
    expect($sessions.get().map(row => row.linked_prs)).toEqual([[link(true)], []])
  })

  it('turns the watch on through session.pr_link and shows the row it returns', async () => {
    const calls: Array<Record<string, unknown>> = []
    setPrLinkRequestForTests(async (_sid, params) => {
      calls.push(params)

      return { linked_prs: [link(params.action === 'watch')] }
    })
    $sessions.set([chat({ linked_prs: [link(false)] })])
    render(<PrWatchToggle pr={PR} sessionId="s1" />)

    const eye = screen.getByRole('button', { name: 'Watch this PR' })
    expect(eye.getAttribute('aria-pressed')).toBe('false')
    fireEvent.click(eye)

    await waitFor(() => expect(screen.getByRole('button', { name: 'Stop watching this PR' })).toBeTruthy())
    expect(calls).toEqual([{ action: 'watch', number: 12, repo: 'owner/repo', session_id: 's1', url: URL }])
    expect($sessions.get()[0].linked_prs?.[0].watching).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Stop watching this PR' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Watch this PR' })).toBeTruthy())
    expect(calls.at(-1)?.action).toBe('unwatch')
  })

  it('puts the eye back when the backend refuses', async () => {
    setPrLinkRequestForTests(async () => {
      throw new Error('not_found')
    })
    $sessions.set([chat({ linked_prs: [] })])
    render(<PrWatchToggle pr={PR} sessionId="s1" />)
    fireEvent.click(screen.getByRole('button', { name: 'Watch this PR' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Watch this PR' }).getAttribute('aria-pressed')).toBe('false')
    )
  })

  it('stays hidden on a backend without links, and for a merged PR', () => {
    $sessions.set([chat()])
    const { container, rerender } = render(<PrWatchToggle pr={PR} sessionId="s1" />)
    expect(container.innerHTML).toBe('')
    $sessions.set([chat({ linked_prs: [link(true)] })])
    rerender(<PrWatchToggle pr={{ ...PR, state: 'merged' }} sessionId="s1" />)
    expect(container.innerHTML).toBe('')
  })
})
