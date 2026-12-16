// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type { ClientSessionState } from '@/app/types'
import { group } from '@/components/pane-shell/tree/model'
import { $activeTreeGroup, $layoutTree } from '@/components/pane-shell/tree/store'
import type { HermesReviewFile, HermesReviewShipInfo } from '@/global'

import { $cloudBindings, recordCloudBinding } from './cloud-bindings'
import { refreshRepoStatus } from './coding-status'
import { stampSessionPrBranch } from './pull-requests'
import {
  $reviewActionTarget,
  $reviewCommitDefault,
  $reviewCommitMsgBusy,
  $reviewDiff,
  $reviewDiffLoading,
  $reviewFiles,
  $reviewIsRepo,
  $reviewLoading,
  $reviewMaxChurn,
  $reviewOpen,
  $reviewRevertTarget,
  $reviewScope,
  $reviewScopeCwd,
  $reviewScopeTarget,
  $reviewSelectedPath,
  $reviewShipBusy,
  $reviewShipInfo,
  $reviewTurnBase,
  clearReviewSelection,
  closeReview,
  commitChanges,
  confirmRevert,
  createOrOpenPr,
  generateCommitMessage,
  openReview,
  openReviewForPath,
  pushChanges,
  refreshReview,
  refreshShipInfo,
  requestRevert,
  revealReview,
  revertReviewFile,
  reviewRepoCwd,
  selectReviewFile,
  stageReviewFile,
  toggleReview,
  unstageReviewFile
} from './review'
import { $activeSessionId, $busy, $currentCwd, $selectedStoredSessionId, $sessions } from './session'
import { $sessionStates, $sessionTiles } from './session-states'
import { $workspaceChangeTick } from './workspace-events'

// requestOneShot is the only cross-module dependency that must be faked (it
// reaches the gateway); everything else routes through window.hermesDesktop.git,
// which we stub per-test like the sibling coding-status.test.ts does.
const requestOneShot = vi.fn(async (_args: unknown) => 'generated message')
vi.mock('@/lib/oneshot', () => ({ requestOneShot: (args: unknown) => requestOneShot(args) }))
// Keep the branch reported after creating a PR independent of a real host checkout.
vi.mock('./coding-status', () => ({
  refreshRepoStatus: vi.fn(),
  repoStatusForCwd: () => ({ get: () => ({ branch: 'feature' }) })
}))
vi.mock('./pull-requests', () => ({ stampSessionPrBranch: vi.fn() }))

function file(path: string, over: Partial<HermesReviewFile> = {}): HermesReviewFile {
  return { path, status: 'modified', staged: false, added: 1, removed: 0, ...over } as HermesReviewFile
}

function deferred<T>() {
  let reject!: (reason?: unknown) => void
  let resolve!: (value: T | PromiseLike<T>) => void

  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })

  return { promise, reject, resolve }
}

type ReviewStub = Record<string, ReturnType<typeof vi.fn>>

// Install a review bridge on window.hermesDesktop. Any op not supplied defaults
// to a resolved no-op so a test only declares what it exercises.
function stubReview(over: ReviewStub = {}) {
  const review: ReviewStub = {
    list: vi.fn(async () => ({ files: [] })),
    diff: vi.fn(async () => ''),
    stage: vi.fn(async () => undefined),
    unstage: vi.fn(async () => undefined),
    revert: vi.fn(async () => undefined),
    revParse: vi.fn(async () => null),
    commit: vi.fn(async () => undefined),
    commitContext: vi.fn(async () => ({ diff: 'd', recent: 'r' })),
    push: vi.fn(async () => undefined),
    shipInfo: vi.fn(async () => ({ ghReady: false, pr: null })),
    createPr: vi.fn(async () => ({ url: 'https://example.com/pr/1' })),
    ...over
  }

  ;(window as unknown as { hermesDesktop?: unknown }).hermesDesktop = {
    git: { review },
    openExternal: vi.fn()
  }

  return review
}

beforeEach(() => {
  vi.mocked(refreshRepoStatus).mockClear()
  requestOneShot.mockClear()
  requestOneShot.mockResolvedValue('generated message')
  // Reset stores touched across tests.
  $reviewOpen.set(false)
  $reviewFiles.set([])
  $reviewLoading.set(false)
  $reviewIsRepo.set(true)
  $reviewDiff.set(null)
  $reviewDiffLoading.set(false)
  $reviewSelectedPath.set(null)
  $reviewShipInfo.set({ ghReady: false, pr: null })
  $reviewShipBusy.set(false)
  $reviewCommitMsgBusy.set(false)
  $reviewRevertTarget.set(undefined)
  $reviewScope.set('uncommitted')
  $reviewTurnBase.set({})
  $reviewScopeCwd.set(null)
  $reviewScopeTarget.set('main')
  $currentCwd.set('/repo')
  $busy.set(false)
  $sessionStates.set({})
})

afterEach(() => {
  closeReview()
  $sessionTiles.set([])
  $sessions.set([])
  $activeTreeGroup.set(null)
  $layoutTree.set(null)
  $cloudBindings.set(new Map())
  $activeSessionId.set(null)
  $selectedStoredSessionId.set(null)
  vi.clearAllTimers()
  vi.useRealTimers()
  delete (window as unknown as { hermesDesktop?: unknown }).hermesDesktop
})

describe('refreshReview', () => {
  it('is a no-op that clears state when the pane is closed', async () => {
    const review = stubReview()
    $reviewOpen.set(false)
    $reviewFiles.set([file('a.ts')])

    await refreshReview()

    expect(review.list).not.toHaveBeenCalled()
    expect($reviewFiles.get()).toEqual([])
    expect($reviewLoading.get()).toBe(false)
  })

  it('flags not-a-repo (and clears loading) when there is no bridge/cwd', async () => {
    delete (window as unknown as { hermesDesktop?: unknown }).hermesDesktop
    $reviewOpen.set(true)
    $reviewLoading.set(true)

    await refreshReview()

    expect($reviewIsRepo.get()).toBe(false)
    expect($reviewLoading.get()).toBe(false)
  })

  it('populates the changed-file list from the bridge', async () => {
    stubReview({ list: vi.fn(async () => ({ files: [file('a.ts'), file('b.ts')] })) })
    $reviewOpen.set(true)

    await refreshReview()

    expect($reviewFiles.get().map(f => f.path)).toEqual(['a.ts', 'b.ts'])
    expect($reviewIsRepo.get()).toBe(true)
    expect($reviewLoading.get()).toBe(false)
  })

  it('filters excluded paths (node_modules et al.) out of the list', async () => {
    stubReview({ list: vi.fn(async () => ({ files: [file('src/a.ts'), file('node_modules/x/index.js')] })) })
    $reviewOpen.set(true)

    await refreshReview()

    expect($reviewFiles.get().map(f => f.path)).toEqual(['src/a.ts'])
  })

  it('drops a selection whose file vanished from the new list', async () => {
    stubReview({ list: vi.fn(async () => ({ files: [file('kept.ts')] })) })
    $reviewOpen.set(true)
    $reviewSelectedPath.set('gone.ts')
    $reviewDiff.set('old diff')

    await refreshReview()

    expect($reviewSelectedPath.get()).toBeNull()
    expect($reviewDiff.get()).toBeNull()
  })

  it('clears the list but keeps isRepo true when the bridge throws', async () => {
    stubReview({
      list: vi.fn(async () => {
        throw new Error('git failed')
      })
    })
    $reviewOpen.set(true)
    $reviewFiles.set([file('stale.ts')])

    await refreshReview()

    expect($reviewFiles.get()).toEqual([])
    expect($reviewIsRepo.get()).toBe(true)
    expect($reviewLoading.get()).toBe(false)
  })

  it('keeps a new repository loading when the previous request rejects during the debounce gap', async () => {
    vi.useFakeTimers()

    const repoA = deferred<{ files: HermesReviewFile[] }>()
    const repoB = deferred<{ files: HermesReviewFile[] }>()

    const review = stubReview({
      list: vi.fn((cwd: string) => (cwd === '/repo-a' ? repoA.promise : repoB.promise))
    })

    $reviewOpen.set(true)
    $currentCwd.set('/repo-a')

    const staleRefresh = refreshReview()
    expect($reviewLoading.get()).toBe(true)

    $currentCwd.set('/repo-b')
    expect($reviewLoading.get()).toBe(true)

    repoA.reject(new Error('repo A disappeared'))
    await staleRefresh

    expect($reviewLoading.get()).toBe(true)
    expect($reviewFiles.get()).toEqual([])

    await vi.advanceTimersByTimeAsync(100)
    expect(review.list).toHaveBeenLastCalledWith('/repo-b', 'uncommitted', null)

    repoB.resolve({ files: [file('b.ts')] })
    await vi.runAllTimersAsync()
    await Promise.resolve()

    expect($reviewFiles.get().map(entry => entry.path)).toEqual(['b.ts'])
    expect($reviewLoading.get()).toBe(false)
  })

  it('does not let an older list response clear a newer direct selection', async () => {
    const pendingList = deferred<{ files: HermesReviewFile[] }>()
    stubReview({ list: vi.fn(() => pendingList.promise), diff: vi.fn(async () => 'new diff') })
    $reviewOpen.set(true)

    const staleRefresh = refreshReview()
    await selectReviewFile(file('b.ts'))

    pendingList.resolve({ files: [file('a.ts')] })
    await staleRefresh

    expect($reviewSelectedPath.get()).toBe('b.ts')
    expect($reviewDiff.get()).toBe('new diff')
  })

  it('does not let an older finally clear a newer in-flight refresh spinner', async () => {
    const first = deferred<{ files: HermesReviewFile[] }>()
    const second = deferred<{ files: HermesReviewFile[] }>()
    let call = 0
    stubReview({ list: vi.fn(() => (++call === 1 ? first.promise : second.promise)) })
    $reviewOpen.set(true)

    const staleRefresh = refreshReview()
    const currentRefresh = refreshReview()

    first.reject(new Error('older request failed'))
    await staleRefresh
    expect($reviewLoading.get()).toBe(true)

    second.resolve({ files: [file('current.ts')] })
    await currentRefresh

    expect($reviewFiles.get().map(entry => entry.path)).toEqual(['current.ts'])
    expect($reviewLoading.get()).toBe(false)
  })
})

describe('$reviewMaxChurn', () => {
  it('is the largest added+removed across files', () => {
    $reviewFiles.set([file('a', { added: 3, removed: 2 }), file('b', { added: 10, removed: 1 }), file('c')])
    expect($reviewMaxChurn.get()).toBe(11)
  })

  it('is 0 for an empty list', () => {
    $reviewFiles.set([])
    expect($reviewMaxChurn.get()).toBe(0)
  })
})

describe('selectReviewFile', () => {
  it('sets the selected path and fetches its diff', async () => {
    const review = stubReview({ diff: vi.fn(async () => 'the diff') })

    await selectReviewFile(file('a.ts'))

    expect($reviewSelectedPath.get()).toBe('a.ts')
    expect($reviewDiff.get()).toBe('the diff')
    expect($reviewDiffLoading.get()).toBe(false)
    expect(review.diff).toHaveBeenCalledWith('/repo', 'a.ts', 'uncommitted', null, false)
  })

  it('fetches the diff for the selected scope and base', async () => {
    const review = stubReview({ diff: vi.fn(async () => 'd') })
    $reviewScope.set('branch')

    await selectReviewFile(file('a.ts'))
    expect(review.diff).toHaveBeenCalledWith('/repo', 'a.ts', 'branch', null, false)

    $reviewScope.set('lastTurn')
    $reviewTurnBase.set({ '/repo': 'abc123' })
    await selectReviewFile(file('a.ts'))
    expect(review.diff).toHaveBeenCalledWith('/repo', 'a.ts', 'lastTurn', 'abc123', false)
  })

  it('coerces a falsy diff to empty string (not null)', async () => {
    stubReview({ diff: vi.fn(async () => '') })

    await selectReviewFile(file('a.ts'))

    expect($reviewDiff.get()).toBe('')
  })

  it('sets diff null when there is no bridge', async () => {
    delete (window as unknown as { hermesDesktop?: unknown }).hermesDesktop

    await selectReviewFile(file('a.ts'))

    expect($reviewSelectedPath.get()).toBe('a.ts')
    expect($reviewDiff.get()).toBeNull()
  })

  it('does not let an older same-path diff overwrite a newer selection request', async () => {
    const first = deferred<string>()
    const second = deferred<string>()
    let call = 0
    stubReview({ diff: vi.fn(() => (++call === 1 ? first.promise : second.promise)) })

    const staleSelection = selectReviewFile(file('a.ts'))
    const currentSelection = selectReviewFile(file('a.ts'))

    second.resolve('current diff')
    await currentSelection
    first.resolve('stale diff')
    await staleSelection

    expect($reviewSelectedPath.get()).toBe('a.ts')
    expect($reviewDiff.get()).toBe('current diff')
    expect($reviewDiffLoading.get()).toBe(false)
  })

  it('clears path, diff and loading', () => {
    $reviewSelectedPath.set('a.ts')
    $reviewDiff.set('x')
    $reviewDiffLoading.set(true)

    clearReviewSelection()

    expect($reviewSelectedPath.get()).toBeNull()
    expect($reviewDiff.get()).toBeNull()
    expect($reviewDiffLoading.get()).toBe(false)
  })
})

function localTile(storedSessionId: string, cwd: string) {
  const runtimeId = `rt-${storedSessionId}`
  $sessionTiles.set([...$sessionTiles.get(), { runtimeId, storedSessionId }])
  $sessionStates.set({ ...$sessionStates.get(), [runtimeId]: { ...sessionState(false, cwd), storedSessionId } })
  recordCloudBinding({ session_id: runtimeId, info: { terminal_backend: 'local' } })
}

describe('view state', () => {
  it('openReview opens the pane and kicks off a refresh', async () => {
    const review = stubReview()
    openReview()
    expect($reviewOpen.get()).toBe(true)
    expect($reviewScopeCwd.get()).toBeNull()
    // openReview fires refreshReview + refreshShipInfo without awaiting.
    await Promise.resolve()
    await Promise.resolve()
    expect(review.list).toHaveBeenCalledWith('/repo', 'uncommitted', null)
  })

  it('openReview pins the pane to a tile worktree when scoped', async () => {
    const review = stubReview({
      list: vi.fn(async () => ({ files: [file('tile.ts')] }))
    })

    openReview('/tile-worktree')
    expect($reviewOpen.get()).toBe(true)
    expect($reviewScopeCwd.get()).toBe('/tile-worktree')
    await Promise.resolve()
    await Promise.resolve()
    expect(review.list).toHaveBeenCalledWith('/tile-worktree', 'uncommitted', null)
  })

  it('revealReview re-homes the origin when the repo stays the same', () => {
    stubReview()
    localTile('project-a', '/tile-worktree')
    localTile('project-b', '/tile-worktree')
    openReview('/tile-worktree', 'tile:project-a')

    revealReview('/tile-worktree', 'tile:project-b')

    expect($reviewScopeTarget.get()).toBe('tile:project-b')
  })

  it('narrow toggle re-homes the origin before showing the overlay', () => {
    const originalMatchMedia = window.matchMedia

    Object.defineProperty(window, 'matchMedia', {
      configurable: true,
      value: vi.fn(() => ({ matches: true }))
    })

    try {
      stubReview()
      localTile('project-a', '/project-a')
      localTile('project-b', '/project-b')
      openReview('/project-a', 'tile:project-a')

      toggleReview('/project-b', 'tile:project-b')

      expect($reviewScopeCwd.get()).toBe('/project-b')
      expect($reviewScopeTarget.get()).toBe('tile:project-b')
    } finally {
      Object.defineProperty(window, 'matchMedia', { configurable: true, value: originalMatchMedia })
    }
  })

  it('closeReview closes the pane, clears selection, and drops scope', () => {
    stubReview()
    $reviewOpen.set(true)
    $reviewScopeCwd.set('/tile-worktree')
    $reviewSelectedPath.set('a.ts')
    $reviewDiff.set('x')

    closeReview()

    expect($reviewOpen.get()).toBe(false)
    expect($reviewScopeCwd.get()).toBeNull()
    expect($reviewScopeTarget.get()).toBe('main')
    expect($reviewSelectedPath.get()).toBeNull()
    expect($reviewDiff.get()).toBeNull()
  })

  it('scoped pane ignores main-pane cwd changes', async () => {
    const review = stubReview({
      list: vi.fn(async (cwd: string) => ({ files: [file(cwd === '/tile' ? 'tile.ts' : 'main.ts')] }))
    })

    openReview('/tile')
    await Promise.resolve()
    await Promise.resolve()
    review.list.mockClear()

    // Main session hops repos; the pane is still pinned to the tile.
    $currentCwd.set('/somewhere-else')
    await Promise.resolve()
    await Promise.resolve()

    expect($reviewScopeCwd.get()).toBe('/tile')
    expect(review.list).not.toHaveBeenCalled()
  })

  it('keeps openReviewForPath ownership when a debounced refresh was already pending', async () => {
    vi.useFakeTimers()
    const directList = deferred<{ files: HermesReviewFile[] }>()
    const review = stubReview({ list: vi.fn(() => directList.promise), diff: vi.fn(async () => 'target diff') })
    localTile('project-b', '/repo-next')
    $reviewOpen.set(true)

    // A repository move arms the debounce before the direct file-open intent.
    $currentCwd.set('/repo-next')
    const openTarget = openReviewForPath('/repo-next/target.ts', '/repo-next', 'tile:project-b')

    expect(review.list).toHaveBeenCalledTimes(1)
    expect($reviewScopeTarget.get()).toBe('tile:project-b')
    await vi.advanceTimersByTimeAsync(100)

    directList.resolve({ files: [file('target.ts')] })
    await openTarget

    expect(review.list).toHaveBeenCalledTimes(1)
    expect($reviewSelectedPath.get()).toBe('target.ts')
    expect($reviewDiff.get()).toBe('target diff')
  })
})

describe('host checkout ownership', () => {
  it('revokes a primary pin when its receipt is lost after focus moves to a tile', async () => {
    const review = stubReview()
    $selectedStoredSessionId.set('original')
    $activeSessionId.set('rt-original')
    $sessionStates.set({ 'rt-original': { ...sessionState(false, '/original'), storedSessionId: 'original' } })
    recordCloudBinding({ session_id: 'rt-original', info: { terminal_backend: 'local' } })
    revealReview('/original')
    localTile('other', '/other')
    $layoutTree.set(group(['workspace', 'session-tile:other'], { active: 'session-tile:other', id: 'main' }))
    $activeTreeGroup.set('main')
    expect(reviewRepoCwd()).toBe('/original')
    recordCloudBinding({ session_id: 'rt-original', info: {} })
    await stageReviewFile(null)
    expect(reviewRepoCwd()).not.toBe('/original')
    expect(review.stage).not.toHaveBeenCalledWith('/original', null)
  })

  it('follows the focused tile composer with or without a checkout pin', () => {
    stubReview()
    localTile('other', '/other')
    $layoutTree.set(group(['workspace', 'session-tile:other'], { active: 'session-tile:other', id: 'main' }))
    $activeTreeGroup.set('main')
    openReview()
    expect($reviewActionTarget.get()).toBe('tile:other')
    revealReview('/other')
    $activeTreeGroup.set(null)
    expect($reviewActionTarget.get()).toBe('tile:other')
    recordCloudBinding({ session_id: 'rt-other', info: {} })
    expect(reviewRepoCwd()).not.toBe('/other')
  })

  it('stamps the pinned tile session instead of the focused session', async () => {
    stubReview()
    localTile('original', '/original')
    localTile('other', '/other')
    $sessions.set([
      { git_repo_root: '/original', id: 'original' },
      { git_repo_root: '/other', id: 'other' }
    ] as typeof $sessions.value)
    openReview('/original', 'tile:original')
    $layoutTree.set(group(['workspace', 'session-tile:other'], { active: 'session-tile:other', id: 'main' }))
    $activeTreeGroup.set('main')
    await createOrOpenPr()
    expect(stampSessionPrBranch).toHaveBeenCalledWith('original', '/original', 'feature')
  })

  it('keeps a Local tile pin only while its own receipt is valid', async () => {
    const review = stubReview()
    localTile('tile-tip', '/tile')
    openReview('/tile', 'tile:tile-tip')
    $currentCwd.set('/main')
    expect(reviewRepoCwd()).toBe('/tile')
    expect(review.list).toHaveBeenCalledWith('/tile', 'uncommitted', null)
    recordCloudBinding({ session_id: 'rt-tile-tip', info: {} })
    expect.soft($reviewScopeCwd.get()).toBeNull()
    expect.soft($reviewScopeTarget.get()).toBe('main')
    await stageReviewFile(null)
    expect(review.stage).not.toHaveBeenCalledWith('/tile', null)
  })

  it('does not let a Local primary authorize a Cloud or unbound tile transcript', async () => {
    const review = stubReview()
    $selectedStoredSessionId.set('main-tip')
    $activeSessionId.set('primary')
    $sessionStates.set({
      primary: { ...sessionState(false, '/project-b'), storedSessionId: 'main-tip' },
      cloud: { ...sessionState(false, '/project-a'), storedSessionId: 'cloud-tip' }
    })
    $sessionTiles.set([{ runtimeId: 'cloud', storedSessionId: 'cloud-tip' }, { storedSessionId: 'unbound' }])
    recordCloudBinding({ session_id: 'primary', info: { terminal_backend: 'local' } })
    recordCloudBinding({
      session_id: 'cloud',
      info: { launch_request: { execution_target: 'sandbox' }, terminal_backend: 'sandbox' }
    })

    await openReviewForPath('edit.ts', '/project-a', 'tile:cloud-tip')
    revealReview('/project-a', 'tile:unbound')
    expect.soft($reviewScopeCwd.get()).toBeNull()
    expect.soft(review.list).not.toHaveBeenCalled()
    expect.soft(review.shipInfo).not.toHaveBeenCalled()
  })

  it('discards errors from mutations and message generation after losing the checkout', async () => {
    const stale = deferred<never>()
    stubReview({ stage: vi.fn(() => stale.promise), commitContext: vi.fn(() => stale.promise) })
    openReview()
    const stage = stageReviewFile(null)
    const message = generateCommitMessage()
    $selectedStoredSessionId.set('unresolved')
    stale.reject(new Error('not a checkout anymore'))
    expect(await Promise.allSettled([stage, message])).toEqual([
      { status: 'fulfilled', value: undefined },
      { status: 'fulfilled', value: '' }
    ])
  })

  it('keeps shortcut, transcript, and refresh paths inert through unresolved and Cloud focus', async () => {
    vi.useFakeTimers()
    const review = stubReview()
    $selectedStoredSessionId.set('tip')
    $activeSessionId.set('rt')
    $sessionStates.set({ rt: { ...sessionState(false), storedSessionId: 'tip' } })
    toggleReview()
    expect($reviewOpen.get()).toBe(true)
    await openReviewForPath('edit.ts', '/repo', 'tile:tip')
    await stageReviewFile(null)
    recordCloudBinding({
      session_id: 'rt',
      info: { launch_request: { execution_target: 'sandbox' }, terminal_backend: 'sandbox' }
    })
    revealReview('/repo', 'tile:tip')
    $busy.set(true)
    $busy.set(false)
    $workspaceChangeTick.set($workspaceChangeTick.get() + 1)
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(150)
    await refreshReview()
    await refreshShipInfo()
    await selectReviewFile(file('edit.ts'))
    await unstageReviewFile('edit.ts')
    await revertReviewFile(null)
    await commitChanges('no')
    await pushChanges()
    await createOrOpenPr()
    await generateCommitMessage()
    expect(reviewRepoCwd()).toBeNull()
    expect($reviewScopeCwd.get()).toBeNull()
    expect($reviewScopeTarget.get()).toBe('main')
    expect.soft($reviewSelectedPath.get()).toBeNull()
    expect.soft(refreshRepoStatus).not.toHaveBeenCalled()
    for (const op of Object.values(review)) {
      expect.soft(op).not.toHaveBeenCalled()
    }
  })

  it('revokes a Local pin and drops its late work even if the same checkout is confirmed again', async () => {
    vi.useFakeTimers()
    const pending = deferred<void>()
    const review = stubReview({
      list: vi.fn(async () => ({ files: [file('old.ts')] })),
      shipInfo: vi.fn(async () => ({ ghReady: true, pr: null })),
      diff: vi.fn(async () => 'old diff'),
      stage: vi.fn(() => pending.promise),
      commitContext: vi.fn(async () => ({ diff: 'old diff', recent: '' })),
      createPr: vi.fn(async () => ({ url: 'https://example.com/old' }))
    })
    const local = { session_id: 'local', info: { terminal_backend: 'local' } }
    $sessionStates.set({ local: { ...sessionState(false), storedSessionId: 'tip' } })
    $sessionTiles.set([{ runtimeId: 'local', storedSessionId: 'tip' }])
    $selectedStoredSessionId.set('tip')
    $activeSessionId.set('local')
    recordCloudBinding(local)
    openReview('/repo', 'tile:tip')
    requestRevert(null)
    const oldDiff = selectReviewFile(file('old.ts'))
    const oldMessage = generateCommitMessage()
    const oldPr = createOrOpenPr()
    const oldStage = stageReviewFile(null)

    recordCloudBinding({ session_id: 'local', info: {} })
    expect($reviewScopeCwd.get()).toBeNull()
    expect($reviewScopeTarget.get()).toBe('main')
    expect.soft($reviewRevertTarget.get()).toBeUndefined()
    expect.soft($reviewShipBusy.get()).toBe(false)
    expect.soft($reviewCommitMsgBusy.get()).toBe(false)
    recordCloudBinding(local)
    review.list.mockClear()
    review.shipInfo.mockClear()
    pending.resolve()
    await Promise.all([oldDiff, oldPr, oldStage])
    expect.soft(await oldMessage).toBe('')
    expect.soft(requestOneShot).not.toHaveBeenCalled()
    expect.soft(window.hermesDesktop?.openExternal).not.toHaveBeenCalled()
    expect.soft(refreshRepoStatus).not.toHaveBeenCalled()
    expect.soft(review.list).not.toHaveBeenCalled()
    expect.soft(review.shipInfo).not.toHaveBeenCalled()
    expect($reviewDiff.get()).toBeNull()
    expect($reviewFiles.get()).toEqual([])
  })
})

describe('mutations', () => {
  it('stageReviewFile forwards the path and re-syncs', async () => {
    const review = stubReview()
    $reviewOpen.set(true) // refreshReview only lists when the pane is open
    await stageReviewFile('a.ts')
    expect(review.stage).toHaveBeenCalledWith('/repo', 'a.ts')
    expect(review.list).toHaveBeenCalled()
  })
})

describe('revert confirm dialog', () => {
  it('requestRevert(null) encodes the "revert all" target distinctly from closed', () => {
    requestRevert(null)
    expect($reviewRevertTarget.get()).toEqual({ path: null })
  })

  it('confirmRevert closes the dialog then performs the revert', async () => {
    const review = stubReview()
    requestRevert('a.ts')

    await confirmRevert()

    expect($reviewRevertTarget.get()).toBeUndefined()
    expect(review.revert).toHaveBeenCalledWith('/repo', 'a.ts')
  })

  it('confirmRevert is a no-op when nothing is pending', async () => {
    const review = stubReview()
    $reviewRevertTarget.set(undefined)

    await confirmRevert()

    expect(review.revert).not.toHaveBeenCalled()
  })
})

describe('ship flow', () => {
  it('commitChanges commits the trimmed message and toggles the busy flag', async () => {
    const review = stubReview()
    const seen: boolean[] = []
    const unsub = $reviewShipBusy.subscribe(v => seen.push(v))

    await commitChanges('  a message  ', { push: true })

    expect(review.commit).toHaveBeenCalledWith('/repo', 'a message', true)
    expect(seen).toContain(true)
    expect($reviewShipBusy.get()).toBe(false)
    unsub()
  })

  it('commitChanges bails on a blank message', async () => {
    const review = stubReview()
    await commitChanges('   ')
    expect(review.commit).not.toHaveBeenCalled()
  })

  it('createOrOpenPr opens the existing PR without creating a new one', async () => {
    const review = stubReview()
    $reviewShipInfo.set({ ghReady: true, pr: { url: 'https://example.com/pr/9' } } as HermesReviewShipInfo)

    await createOrOpenPr()

    expect(review.createPr).not.toHaveBeenCalled()
    expect(
      (window.hermesDesktop as unknown as { openExternal: ReturnType<typeof vi.fn> }).openExternal
    ).toHaveBeenCalledWith('https://example.com/pr/9')
  })

  it('createOrOpenPr creates a PR when none exists, then opens it', async () => {
    const review = stubReview({ createPr: vi.fn(async () => ({ url: 'https://example.com/pr/new' })) })
    $reviewShipInfo.set({ ghReady: true, pr: null })

    await createOrOpenPr()

    expect(review.createPr).toHaveBeenCalledWith('/repo')
    expect(
      (window.hermesDesktop as unknown as { openExternal: ReturnType<typeof vi.fn> }).openExternal
    ).toHaveBeenCalledWith('https://example.com/pr/new')
  })
})

describe('refreshShipInfo', () => {
  it('resets ship info when there is no bridge', async () => {
    delete (window as unknown as { hermesDesktop?: unknown }).hermesDesktop
    $reviewShipInfo.set({ ghReady: true, pr: { url: 'x' } } as HermesReviewShipInfo)

    await refreshShipInfo()

    expect($reviewShipInfo.get()).toEqual({ ghReady: false, pr: null })
  })

  it('resets ship info when the bridge throws', async () => {
    stubReview({
      shipInfo: vi.fn(async () => {
        throw new Error('gh missing')
      })
    })
    $reviewShipInfo.set({ ghReady: true, pr: { url: 'x' } } as HermesReviewShipInfo)

    await refreshShipInfo()

    expect($reviewShipInfo.get()).toEqual({ ghReady: false, pr: null })
  })
})

describe('generateCommitMessage', () => {
  it('returns a one-shot message from the working-tree diff', async () => {
    stubReview()

    const msg = await generateCommitMessage('avoid this')

    expect(msg).toBe('generated message')
    expect(requestOneShot).toHaveBeenCalledWith(
      expect.objectContaining({
        template: 'commit_message',
        variables: expect.objectContaining({ avoid: 'avoid this', diff: 'd', recent_commits: 'r' })
      })
    )
    expect($reviewCommitMsgBusy.get()).toBe(false)
  })

  it('returns empty (no model call) when the diff is blank', async () => {
    stubReview({ commitContext: vi.fn(async () => ({ diff: '   ', recent: '' })) })

    const msg = await generateCommitMessage()

    expect(msg).toBe('')
    expect(requestOneShot).not.toHaveBeenCalled()
  })

  it('returns empty when the bridge lacks commitContext', async () => {
    const review = stubReview()
    delete review.commitContext

    const msg = await generateCommitMessage()

    expect(msg).toBe('')
  })
})

describe('$reviewCommitDefault', () => {
  it('remembers the split-button default action', () => {
    $reviewCommitDefault.set('commitPush')
    expect($reviewCommitDefault.get()).toBe('commitPush')
    $reviewCommitDefault.set('commit')
    expect($reviewCommitDefault.get()).toBe('commit')
  })
})

describe('$reviewScope', () => {
  it('round-trips the three diff scopes', () => {
    expect($reviewScope.get()).toBe('uncommitted')
    $reviewScope.set('branch')
    expect($reviewScope.get()).toBe('branch')
    $reviewScope.set('lastTurn')
    expect($reviewScope.get()).toBe('lastTurn')
    $reviewScope.set('uncommitted')
    expect($reviewScope.get()).toBe('uncommitted')
  })
})

describe('$reviewTurnBase', () => {
  it('maps each repo cwd to its last-turn HEAD baseline', () => {
    expect($reviewTurnBase.get()).toEqual({})
    $reviewTurnBase.set({ '/repo': 'abc123' })
    expect($reviewTurnBase.get()).toEqual({ '/repo': 'abc123' })
  })

  it('caps tracked baselines at MAX_TURN_BASES, evicting the least-recently captured', async () => {
    stubReview({ revParse: vi.fn(async (cwd: string) => `sha-${cwd}`) })

    // Start with the map already full of older baselines.
    $reviewTurnBase.set(Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`/old-${i}`, `sha-${i}`])))

    // A fresh turn in a ninth repo must evict the oldest (/old-0), not grow.
    $sessionStates.set({ rt_cap: localTurn('rt_cap', '/new-repo') })

    await new Promise(resolve => setTimeout(resolve, 0))

    const bases = $reviewTurnBase.get()
    expect(Object.keys(bases)).toHaveLength(8)
    expect(bases['/new-repo']).toBe('sha-/new-repo')
    expect(bases['/old-0']).toBeUndefined()
    expect(bases['/old-7']).toBeDefined()

    // Re-capturing an existing cwd refreshes it without growing the map.
    $sessionStates.set({ rt_recapture: localTurn('rt_recapture', '/old-1') })

    await new Promise(resolve => setTimeout(resolve, 0))

    expect($reviewTurnBase.get()['/old-1']).toBe('sha-/old-1')
    expect(Object.keys($reviewTurnBase.get())).toHaveLength(8)
  })
})

const sessionState = (busy: boolean, cwd = '/repo'): ClientSessionState => ({ busy, cwd }) as ClientSessionState

function localTurn(runtime: string, cwd: string): ClientSessionState {
  recordCloudBinding({ session_id: runtime, info: { terminal_backend: 'local' } })

  return { ...sessionState(true, cwd), storedSessionId: `${runtime}-tip` }
}

describe('turn baseline capture', () => {
  it('only probes confirmed Local turns and ignores a baseline after its receipt is revoked', async () => {
    const review = stubReview({ revParse: vi.fn(async () => 'stale') })
    recordCloudBinding({
      session_id: 'cloud',
      info: { launch_request: { execution_target: 'sandbox' }, terminal_backend: 'sandbox' }
    })
    $sessionStates.set({
      cloud: { ...sessionState(true, '/project-a'), storedSessionId: 'cloud-tip' },
      unresolved: { ...sessionState(true, '/project-a'), storedSessionId: 'other-tip' },
      local: localTurn('local', '/project-b')
    })
    recordCloudBinding({ session_id: 'local', info: {} })
    await Promise.resolve()
    expect(review.revParse).toHaveBeenCalledExactlyOnceWith('/project-b', 'HEAD')
    expect($reviewTurnBase.get()).toEqual({})
  })

  it('captures HEAD per-cwd when a session turn starts', async () => {
    stubReview({ revParse: vi.fn(async () => 'deadbeef') })

    $sessionStates.set({ rt_capture: localTurn('rt_capture', '/repo') })

    await new Promise(resolve => setTimeout(resolve, 0))
    expect($reviewTurnBase.get()).toEqual({ '/repo': 'deadbeef' })
  })

  it('keys baselines by cwd so background / tile worktrees get their own', async () => {
    stubReview({ revParse: vi.fn(async (cwd: string) => (cwd === '/tile' ? 'tile-sha' : 'main-sha')) })

    $sessionStates.set({ rt_main: localTurn('rt_main', '/repo'), rt_tile: localTurn('rt_tile', '/tile') })

    await new Promise(resolve => setTimeout(resolve, 0))
    expect($reviewTurnBase.get()).toEqual({ '/repo': 'main-sha', '/tile': 'tile-sha' })
  })

  it('leaves the baseline empty when there is no git bridge', async () => {
    delete (window as unknown as { hermesDesktop?: unknown }).hermesDesktop

    $sessionStates.set({ rt_nobridge: localTurn('rt_nobridge', '/repo') })

    await new Promise(resolve => setTimeout(resolve, 0))
    expect($reviewTurnBase.get()).toEqual({})
  })
})

describe('mutation gating', () => {
  it('skips stage/unstage/revert when the scope is not uncommitted', async () => {
    const review = stubReview()
    $reviewScope.set('branch')

    await stageReviewFile('a.ts')
    await unstageReviewFile('a.ts')
    await revertReviewFile('a.ts')

    expect(review.stage).not.toHaveBeenCalled()
    expect(review.unstage).not.toHaveBeenCalled()
    expect(review.revert).not.toHaveBeenCalled()
  })

  it('still mutates under the default uncommitted scope', async () => {
    const review = stubReview()

    await stageReviewFile('a.ts')

    expect(review.stage).toHaveBeenCalledWith('/repo', 'a.ts')
  })
})
