import { afterEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/types/hermes'

const mocks = vi.hoisted(() => ({ notify: vi.fn(), notifyError: vi.fn() }))

vi.mock('./notifications', () => ({ notify: mocks.notify, notifyError: mocks.notifyError }))

const {
  $autoSettleLocal,
  $autoSettleWrites,
  autoSettleAllowed,
  autoSettleSupported,
  chatAutoSettle,
  configureChatAutoSettleForTests,
  confirmAutoSettleWrites,
  resetChatAutoSettleForTests,
  setChatAutoSettle
} = await import('./chat-auto-settle')

const row = (extra: Partial<SessionInfo> = {}) =>
  ({ connection_id: 'local', id: 'chat-1', profile: 'default', ...extra }) as SessionInfo

afterEach(() => {
  resetChatAutoSettleForTests()
  vi.clearAllMocks()
})

describe('chat auto-settle rule', () => {
  it('follows the row; a backend without the field starts at Follow settings', () => {
    expect(chatAutoSettle(row({ auto_settle: 'never' }))).toBe('never')
    expect(chatAutoSettle(row({ auto_settle: null }))).toBeNull()
    expect(autoSettleSupported(row({ auto_settle: null }))).toBe(true)
    expect(autoSettleSupported(row())).toBe(false)
    expect(autoSettleAllowed(row())).toBe(true)
  })

  it('shows a write at once and sends it to the chat\u2019s backend', async () => {
    const remoteWrite = vi.fn(() => Promise.resolve())
    configureChatAutoSettleForTests({ remoteWrite })

    const pending = setChatAutoSettle(row({ auto_settle: null }), 'never')

    expect(autoSettleAllowed(row({ auto_settle: null }))).toBe(false)
    await expect(pending).resolves.toBe(true)
    expect(remoteWrite).toHaveBeenCalledWith(expect.objectContaining({ id: 'chat-1' }), 'never')
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ message: "This chat won't settle on its own" }))
  })

  it('puts a failed write back and says so', async () => {
    configureChatAutoSettleForTests({ remoteWrite: () => Promise.reject(new Error('offline')) })

    await expect(setChatAutoSettle(row({ auto_settle: null }), 'never')).resolves.toBe(false)

    expect(chatAutoSettle(row({ auto_settle: null }))).toBeNull()
    expect($autoSettleWrites.get()).toEqual({})
    expect(mocks.notifyError).toHaveBeenCalled()
  })

  it('drops a write once the rows report it, so a later change elsewhere shows', async () => {
    configureChatAutoSettleForTests({ remoteWrite: () => Promise.resolve() })
    await setChatAutoSettle(row({ auto_settle: null }), 'never')

    confirmAutoSettleWrites([row({ auto_settle: null })])
    expect(Object.keys($autoSettleWrites.get())).toHaveLength(1)

    confirmAutoSettleWrites([row({ auto_settle: 'never' })])
    expect($autoSettleWrites.get()).toEqual({})
    expect(chatAutoSettle(row({ auto_settle: null }))).toBeNull()
  })

  it('keeps the rule on this machine when the backend has no field for it', async () => {
    const remoteWrite = vi.fn(() => Promise.resolve())
    configureChatAutoSettleForTests({ remoteWrite })

    await expect(setChatAutoSettle(row(), 'never')).resolves.toBe(true)

    expect(remoteWrite).not.toHaveBeenCalled()
    expect(chatAutoSettle(row())).toBe('never')
    expect(autoSettleAllowed(row())).toBe(false)
    expect(Object.values($autoSettleLocal.get())).toEqual(['never'])
    // A backend that keeps the rule wins over the local copy.
    expect(chatAutoSettle(row({ auto_settle: null }))).toBeNull()

    await setChatAutoSettle(row(), null)
    expect($autoSettleLocal.get()).toEqual({})
    expect(chatAutoSettle(row())).toBeNull()
  })

  it('keys writes per machine and profile', async () => {
    configureChatAutoSettleForTests({ remoteWrite: () => Promise.resolve() })
    await setChatAutoSettle(row({ auto_settle: null }), 'never')

    expect(chatAutoSettle(row({ auto_settle: null, profile: 'work' }))).toBeNull()
  })
})
