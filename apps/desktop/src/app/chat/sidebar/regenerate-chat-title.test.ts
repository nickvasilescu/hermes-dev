import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { SessionInfo } from '@/hermes'

const mocks = vi.hoisted(() => ({
  applyRenamedSessionTitle: vi.fn(),
  applySessionTitle: vi.fn(),
  loadTranscriptTurns: vi.fn(),
  notify: vi.fn(),
  notifyError: vi.fn(),
  renameSessionPreferringRpc: vi.fn(),
  requestOneShot: vi.fn()
}))

vi.mock('@/lib/oneshot', () => ({ requestOneShot: mocks.requestOneShot }))
vi.mock('@/lib/session-transcript-text', async importOriginal => ({
  ...(await importOriginal<Record<string, unknown>>()),
  loadTranscriptTurns: mocks.loadTranscriptTurns
}))
vi.mock('@/store/projects', () => ({ applyRenamedSessionTitle: mocks.applyRenamedSessionTitle }))
vi.mock('@/store/session', async () => ({
  $activeSessionId: (await import('nanostores')).atom<null | string>(null),
  applySessionTitle: mocks.applySessionTitle
}))
vi.mock('@/store/session-states', async () => ({
  $sessionStates: (await import('nanostores')).atom<Record<string, { storedSessionId?: string }>>({})
}))
vi.mock('@/store/notifications', () => ({ notify: mocks.notify, notifyError: mocks.notifyError }))
vi.mock('./session-actions-menu', () => ({ renameSessionPreferringRpc: mocks.renameSessionPreferringRpc }))

const { $regeneratingTitles, modelDonors, parseGeneratedTitle, regenerateChatTitle, titleTranscript } =
  await import('./regenerate-chat-title')
const { $activeSessionId } = await import('@/store/session')
const { $sessionStates } = await import('@/store/session-states')

const row = { connection_id: 'local', id: 'chat-1', message_count: 6, profile: 'default' } as SessionInfo

beforeEach(() => {
  vi.clearAllMocks()
  $regeneratingTitles.set([])
  $activeSessionId.set(null)
  $sessionStates.set({})
  mocks.loadTranscriptTurns.mockResolvedValue([
    { role: 'user', text: 'Fix the login button' },
    { role: 'assistant', text: 'Done.' },
    { role: 'user', text: 'Now migrate auth to Postgres' }
  ])
  mocks.renameSessionPreferringRpc.mockImplementation((_id: string, title: string) => Promise.resolve({ title }))
})

describe('parseGeneratedTitle', () => {
  it('reads the JSON the prompt asks for', () => {
    expect(parseGeneratedTitle('{"title": "Migrate auth to Postgres"}')).toBe('Migrate auth to Postgres')
  })

  it('reads JSON wrapped in prose or a code fence', () => {
    expect(parseGeneratedTitle('```json\n{"title":"Fix login button"}\n```')).toBe('Fix login button')
  })

  it('takes a bare line without quotes, a Title: prefix or trailing punctuation', () => {
    expect(parseGeneratedTitle('Title: "Postgres connection pool exhaustion."\n')).toBe(
      'Postgres connection pool exhaustion'
    )
  })

  it('refuses an answer instead of a title', () => {
    expect(
      parseGeneratedTitle('Sure, here is how you can migrate your authentication layer to Postgres step by step')
    ).toBeNull()
    expect(parseGeneratedTitle('   ')).toBeNull()
  })
})

describe('titleTranscript', () => {
  it('keeps the opening ask and the latest turns that fit', () => {
    const turns = [
      { role: 'user' as const, text: 'Opening ask' },
      ...Array.from({ length: 30 }, (_, i) => ({
        role: (i % 2 ? 'user' : 'assistant') as 'assistant' | 'user',
        text: `turn ${i} ${'x'.repeat(400)}`
      }))
    ]
    const text = titleTranscript(turns, 3_000)

    expect(text.startsWith('**You:**\n\nOpening ask')).toBe(true)
    expect(text).toContain('earlier turns left out')
    expect(text).toContain('turn 29')
    expect(text).not.toContain('turn 0 ')
    expect(text.length).toBeLessThan(3_200)
  })

  it('is empty for an empty chat', () => {
    expect(titleTranscript([])).toBe('')
  })
})

describe('modelDonors', () => {
  it("borrows the chat's own runtime first, then the chat in front, then the configured model", () => {
    $sessionStates.set({ 'rt-other': { storedSessionId: 'chat-9' }, 'rt-own': { storedSessionId: 'chat-1' } } as never)
    $activeSessionId.set('rt-front')

    expect(modelDonors('chat-1')).toEqual(['rt-own', 'rt-front', null])
    expect(modelDonors('chat-2')).toEqual(['rt-front', null])

    $activeSessionId.set(null)
    expect(modelDonors('chat-2')).toEqual([null])
  })
})

describe('regenerateChatTitle', () => {
  it('falls back to the next donor when a borrowed model fails', async () => {
    $activeSessionId.set('rt-front')
    mocks.requestOneShot
      .mockRejectedValueOnce(new Error('session gone'))
      .mockResolvedValueOnce('{"title": "Migrate auth to Postgres"}')

    await expect(regenerateChatTitle(row, 'Old')).resolves.toBe('Migrate auth to Postgres')

    expect(mocks.requestOneShot.mock.calls.map(([req]) => req.sessionId)).toEqual(['rt-front', null])
  })

  it('writes a title from the conversation on the title model and saves it as a rename', async () => {
    mocks.requestOneShot.mockResolvedValue('{"title": "Migrate auth to Postgres"}')

    await expect(regenerateChatTitle(row, 'Fix login button')).resolves.toBe('Migrate auth to Postgres')

    expect(mocks.requestOneShot).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: null, task: 'title_generation' })
    )
    expect(mocks.requestOneShot.mock.calls[0][0].input).toContain('Now migrate auth to Postgres')
    expect(mocks.renameSessionPreferringRpc).toHaveBeenCalledWith(
      'chat-1',
      'Migrate auth to Postgres',
      'default',
      expect.anything()
    )
    expect(mocks.applySessionTitle).toHaveBeenCalledWith('chat-1', 'Migrate auth to Postgres')
    expect(mocks.applyRenamedSessionTitle).toHaveBeenCalledWith('chat-1', 'Migrate auth to Postgres')
    expect($regeneratingTitles.get()).toEqual([])
  })

  it('leaves a title that still fits alone, and says so', async () => {
    mocks.requestOneShot.mockResolvedValue('{"title": "Fix login button"}')

    await expect(regenerateChatTitle(row, 'Fix login button')).resolves.toBeNull()

    expect(mocks.renameSessionPreferringRpc).not.toHaveBeenCalled()
    expect(mocks.notify).toHaveBeenCalledWith(expect.objectContaining({ message: 'The title still fits' }))
  })

  it('says so when the model answers instead of naming', async () => {
    mocks.requestOneShot.mockResolvedValue('Sure, here is how you can migrate your auth layer to Postgres step by step')

    await expect(regenerateChatTitle(row, 'Old')).resolves.toBeNull()

    expect(mocks.renameSessionPreferringRpc).not.toHaveBeenCalled()
    expect(mocks.notify).toHaveBeenCalledWith(
      expect.objectContaining({ message: "Couldn't come up with a better title" })
    )
  })

  it('reports a failed model call and frees the menu item', async () => {
    mocks.requestOneShot.mockRejectedValue(new Error('Gateway not connected'))

    await expect(regenerateChatTitle(row, 'Old')).resolves.toBeNull()

    expect(mocks.notifyError).toHaveBeenCalledWith(expect.any(Error), "Couldn't regenerate the title")
    expect($regeneratingTitles.get()).toEqual([])
  })

  it('ignores a second request while one is running', async () => {
    let release: (value: string) => void = () => {}
    mocks.requestOneShot.mockReturnValue(new Promise<string>(resolve => (release = resolve)))

    const first = regenerateChatTitle(row, 'Old')

    await expect(regenerateChatTitle(row, 'Old')).resolves.toBeNull()
    await vi.waitFor(() => expect(mocks.requestOneShot).toHaveBeenCalledTimes(1))
    release('{"title": "New name"}')
    await expect(first).resolves.toBe('New name')
  })
})
