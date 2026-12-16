// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  clearLocalTranscriptWatermarks,
  invalidateLocalTranscriptWatermark,
  isLocalTranscriptUnchanged,
  tryLocalLatestSessionMessages
} from './sqlite-transcript'

describe('sqlite-transcript renderer client', () => {
  const getLatestMessages = vi.fn()
  const getSessionRevision = vi.fn()

  beforeEach(() => {
    clearLocalTranscriptWatermarks()
    getLatestMessages.mockReset()
    getSessionRevision.mockReset()
    ;(window as unknown as { hermesDesktop?: unknown }).hermesDesktop = {
      sqliteTranscript: { getLatestMessages, getSessionRevision }
    }
  })

  afterEach(() => {
    clearLocalTranscriptWatermarks()
    delete (window as unknown as { hermesDesktop?: unknown }).hermesDesktop
  })

  it('uses local SQLite fast path and skips warm refresh while revision matches', async () => {
    const rev = { maxRowId: 10, messageCount: 10, profile: 'default', revision: 2, rowCount: 10, sessionId: 's1' }
    getLatestMessages.mockResolvedValue({
      response: {
        messages: [{ content: 'hi', id: 10, role: 'user' }],
        pagination: { has_more: false, limit: 500, next_cursor: null, offset: 0, order: 'latest', returned: 1 },
        profile: 'default',
        session_id: 's1'
      },
      revision: rev
    })
    getSessionRevision.mockResolvedValue(rev)

    const page = await tryLocalLatestSessionMessages(
      's1',
      { connectionId: 'local', profile: 'default' },
      { limit: 500, toolPreviewChars: 2048 }
    )?.page
    expect(page?.messages).toHaveLength(1)
    expect(await isLocalTranscriptUnchanged('s1', { connectionId: 'local', profile: 'default' })).toBe(true)

    // New row lands in SQLite -> returns false so caller refreshes
    getSessionRevision.mockResolvedValue({ ...rev, maxRowId: 11, rowCount: 11 })
    expect(await isLocalTranscriptUnchanged('s1', { connectionId: 'local', profile: 'default' })).toBe(false)

    // Invalidation forces refresh even if revision hasn't changed
    getSessionRevision.mockResolvedValue(rev)
    invalidateLocalTranscriptWatermark('s1', 'default')
    expect(await isLocalTranscriptUnchanged('s1', { connectionId: 'local', profile: 'default' })).toBe(false)
  })

  it('fails closed on remote connections', async () => {
    const page = await tryLocalLatestSessionMessages(
      's1',
      { connectionId: 'remote-ssh', profile: 'default' },
      { limit: 500, toolPreviewChars: 2048 }
    )
    expect(page).toBeNull()
    expect(getLatestMessages).not.toHaveBeenCalled()
    expect(await isLocalTranscriptUnchanged('s1', { connectionId: 'remote-ssh', profile: 'default' })).toBe(false)
  })
})
