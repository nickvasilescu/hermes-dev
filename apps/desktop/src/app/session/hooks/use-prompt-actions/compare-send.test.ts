import { atom } from 'nanostores'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { SubmitTextOptions } from './utils'

// The send's collaborators at their seams: git (the worktree per chat), the gateway (session.create
// and prompt.submit), and the stores a background chat writes to. The fan-out itself is real.
const provisionNewChatWorktree = vi.fn()
const notifyError = vi.fn()
const upsertOptimisticSession = vi.fn()
const settlePendingProjectAfterCreate = vi.fn()
const getCloudTarget = vi.fn()

vi.mock('@/store/cloud-workspace', () => ({ getCloudTarget }))

vi.mock('@/store/new-chat-worktree', () => ({
  folderKey: (folder: string) => folder.replace(/\/+$/, ''),
  provisionNewChatWorktree: (...args: unknown[]) => provisionNewChatWorktree(...args),
  worktreeBaseFor: () => 'main'
}))

vi.mock('../use-session-actions/new-chat-send-target', () => ({
  newChatSendCwd: () => '/Users/me/code/acme-web',
  newChatSendOwner: () => ({ profile: 'default', route: null })
}))

vi.mock('../use-session-actions/session-create-request', () => ({
  // The composer's own pick and options, which a compared model must not inherit.
  desktopSessionCreateParams: async (cwd: string) => ({
    cwd,
    fast: true,
    model: 'claude-sonnet-4.5',
    provider: 'anthropic',
    reasoning_effort: 'xhigh',
    source: 'desktop'
  })
}))

vi.mock('../use-session-actions/pending-project-create', () => ({
  createGatewaySessionForSend: (
    _route: unknown,
    params: Record<string, unknown>,
    request: (method: string, params: unknown) => Promise<unknown>
  ) => request('session.create', params),
  preparePendingProjectForCreate: () => ({ droppedByOlderBackend: false, pending: null, sendOwner: {} }),
  settlePendingProjectAfterCreate: (...args: unknown[]) => settlePendingProjectAfterCreate(...args)
}))

vi.mock('../use-session-actions/utils', () => ({
  upsertOptimisticSession: (...args: unknown[]) => upsertOptimisticSession(...args)
}))

vi.mock('../use-session-actions/created-this-run', () => ({ markSessionCreatedThisRun: () => undefined }))
vi.mock('@/hermes', () => ({ PROMPT_SUBMIT_REQUEST_TIMEOUT_MS: 1000 }))
vi.mock('@/store/gateway', () => ({ requestGatewayForAgent: vi.fn(), retainGatewayForAgent: vi.fn() }))
vi.mock('@/store/native-notifications', () => ({ noteDesktopChatSession: () => undefined }))
vi.mock('@/store/notifications', () => ({ notifyError: (...args: unknown[]) => notifyError(...args) }))
vi.mock('@/store/profile', () => ({ isLegacyNewChatProfile: () => false }))
vi.mock('@/store/session-states', () => ({ isSessionRemote: () => false }))
vi.mock('@/store/session-sync', () => ({ broadcastSessionsChanged: () => undefined }))

vi.mock('@/store/session', () => ({
  $currentModel: atom('claude-sonnet-4.5'),
  $currentProvider: atom('anthropic'),
  $terminalBackend: atom('')
}))

vi.mock('@/store/composer', () => ({
  $composerAttachments: atom([]),
  $freshDraftKey: atom('__new__:draft-1'),
  freezeComposerTransportPayload: (text: string) => ({ displayText: text, missingLabels: [], transportText: text })
}))

const { $comparePick, $compareChatModels, toggleCompareModel } = await import('@/store/compare-models')
const { submitWithCompare } = await import('./compare-send')
const { newChatCloudScope, setNewChatCloudPick } = await import('@/store/new-chat-worktree-cloud')

const GPT = { model: 'gpt-5.2', provider: 'openai' }
const GEMINI = { model: 'gemini-3-pro', provider: 'google' }
const FRESH = { composerScope: null }

interface Call {
  method: string
  params: Record<string, unknown>
}

function harness({ failCreateFor = '', primaryResult = true } = {}) {
  const calls: Call[] = []
  const worktreeDuringPrimary: unknown[] = []

  const requestGateway = vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    calls.push({ method, params })

    if (method === 'session.create') {
      if (params.model === failCreateFor) {
        throw new Error('provider refused')
      }

      return { session_id: `rt-${params.model}`, stored_session_id: `st-${params.model}` }
    }

    return { status: 'accepted' }
  })

  // The ordinary send: it creates and opens the first chat itself (navigation lives there).
  const submitPrimary = vi.fn(async (_text: string, options?: SubmitTextOptions) => {
    worktreeDuringPrimary.push(options?.compareWorkspace)
    options?.onComposerScopeAssigned?.('st-primary')

    return primaryResult
  })

  const deps = {
    requestGateway: requestGateway as never,
    submitPrimary: submitPrimary as never,
    updateSessionState: vi.fn(),
    uploadAttachment: vi.fn()
  }

  return { calls, deps, submitPrimary, worktreeDuringPrimary }
}

const created = (calls: Call[]) => calls.filter(call => call.method === 'session.create').map(call => call.params)
const submitted = (calls: Call[]) => calls.filter(call => call.method === 'prompt.submit').map(call => call.params)

describe('same prompt, several models', () => {
  beforeEach(() => {
    $comparePick.set(null)
    $compareChatModels.set({})
    provisionNewChatWorktree.mockReset()
    provisionNewChatWorktree.mockImplementation(async (cwd: string, _route: unknown, _profile: string, forced) =>
      forced ? `${cwd}/.worktrees/hermes-${provisionNewChatWorktree.mock.calls.length}` : cwd
    )
    notifyError.mockReset()
    upsertOptimisticSession.mockReset()
  })

  it('starts one chat per extra model with the same message, each in its own worktree', async () => {
    toggleCompareModel('__new__:draft-1', GPT)
    toggleCompareModel('__new__:draft-1', GEMINI)
    const { calls, deps, submitPrimary, worktreeDuringPrimary } = harness()

    await expect(submitWithCompare('Fix the login redirect', FRESH, deps)).resolves.toBe(true)
    await vi.waitFor(() => expect(submitted(calls)).toHaveLength(2))

    // The current model's chat goes the ordinary way (it opens), once, with a forced worktree.
    expect(submitPrimary).toHaveBeenCalledTimes(1)
    expect(submitPrimary.mock.calls[0][0]).toBe('Fix the login redirect')
    expect(worktreeDuringPrimary[0]).toMatchObject({ base: 'main', cloud: null })

    // Each extra model: its own create, on its own model and options, in its own worktree.
    const creates = created(calls)

    expect(creates.map(params => [params.model, params.provider])).toEqual([
      ['gpt-5.2', 'openai'],
      ['gemini-3-pro', 'google']
    ])
    expect(creates.every(params => params.reasoning_effort === undefined && params.fast === undefined)).toBe(true)
    expect(new Set(creates.map(params => params.cwd)).size).toBe(2)
    expect(creates.every(params => String(params.cwd).startsWith('/Users/me/code/acme-web/.worktrees/'))).toBe(true)
    expect(provisionNewChatWorktree.mock.calls.every(call => call[3]?.base === 'main')).toBe(true)

    // Same first message into each background chat's own runtime.
    expect(submitted(calls).map(params => [params.session_id, params.text])).toEqual([
      ['rt-gpt-5.2', 'Fix the login redirect'],
      ['rt-gemini-3-pro', 'Fix the login redirect']
    ])

    // Listed (the Inbox shows them), never opened: only the ordinary send navigates.
    expect(upsertOptimisticSession.mock.calls.map(call => call[1])).toEqual(['st-gpt-5.2', 'st-gemini-3-pro'])
    expect($compareChatModels.get()).toEqual({
      'st-gemini-3-pro': 'Gemini 3 Pro',
      'st-gpt-5.2': 'GPT-5.2',
      'st-primary': 'Sonnet 4.5'
    })

    // The pick was spent by the send.
    expect($comparePick.get()).toBeNull()
    await submitWithCompare('Next draft', FRESH, deps)
    expect(worktreeDuringPrimary[1]).toBeUndefined()
  })

  it('keeps going when one model fails, and names it', async () => {
    toggleCompareModel('__new__:draft-1', GPT)
    toggleCompareModel('__new__:draft-1', GEMINI)
    const { calls, deps, submitPrimary } = harness({ failCreateFor: 'gpt-5.2' })

    await submitWithCompare('Fix the login redirect', FRESH, deps)
    await vi.waitFor(() => expect(notifyError).toHaveBeenCalledTimes(1))
    await vi.waitFor(() => expect(submitted(calls)).toHaveLength(1))

    expect(notifyError.mock.calls[0][1]).toBe("Couldn't start the chat on GPT-5.2")
    expect(submitted(calls)[0].session_id).toBe('rt-gemini-3-pro')
    expect(submitPrimary).toHaveBeenCalledTimes(1)
  })

  it('captures the cloud selection before yielding, for both the primary and sibling sends', async () => {
    const cwd = '/Users/me/code/acme-web'
    const { key } = newChatCloudScope(cwd, null, 'default')
    const target = { backend: 'cloud-test', repository: 'example/web', base: 'release', label: 'Cloud' }
    setNewChatCloudPick(key, target)
    getCloudTarget.mockResolvedValue({ ...target })
    toggleCompareModel('__new__:draft-1', GPT)
    const { calls, deps, worktreeDuringPrimary } = harness()

    const sending = submitWithCompare('Send to Cloud', FRESH, deps)
    setNewChatCloudPick(key, null)
    target.base = 'changed'
    await sending
    await vi.waitFor(() => expect(submitted(calls)).toHaveLength(1))

    expect(created(calls)[0]).toMatchObject({
      cwd,
      execution_target: 'cloud-test',
      execution_repository: 'example/web',
      execution_base: 'release'
    })
    expect(worktreeDuringPrimary[0]).toMatchObject({ scopeKey: key, cloud: { ...target, base: 'release' } })
    expect(provisionNewChatWorktree).not.toHaveBeenCalled()
  })

  it('gives the landing its pick back when every chat fails', async () => {
    toggleCompareModel('__new__:draft-1', GPT)
    const { deps } = harness({ failCreateFor: 'gpt-5.2', primaryResult: false })

    await expect(submitWithCompare('Fix the login redirect', FRESH, deps)).resolves.toBe(false)
    await vi.waitFor(() => expect($comparePick.get()).toEqual({ draftKey: '__new__:draft-1', extras: [GPT] }))
  })

  it("starts a compared model on the options remembered for it, not the composer's", async () => {
    const { setModelPreset } = await import('@/store/model-presets')
    setModelPreset('openai', 'gpt-5.2', { effort: 'medium', fast: false })
    toggleCompareModel('__new__:draft-1', GPT)
    const { calls, deps } = harness()

    await submitWithCompare('Fix the login redirect', FRESH, deps)
    await vi.waitFor(() => expect(submitted(calls)).toHaveLength(1))

    expect(created(calls)[0]).toMatchObject({ fast: false, model: 'gpt-5.2', reasoning_effort: 'medium' })
  })

  it('sends only the ordinary way from an existing chat or a queue drain', async () => {
    toggleCompareModel('__new__:draft-1', GPT)
    const { calls, deps, submitPrimary } = harness()

    await submitWithCompare('hi', { composerScope: 'st-existing' }, deps)
    await submitWithCompare('hi', { composerScope: null, fromQueue: true }, deps)

    expect(submitPrimary).toHaveBeenCalledTimes(2)
    expect(calls).toEqual([])
    // Still armed for the landing it was picked on.
    expect($comparePick.get()?.extras).toEqual([GPT])
  })
})
