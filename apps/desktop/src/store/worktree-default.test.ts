// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const getHermesConfigRecord = vi.fn()
const saveHermesConfig = vi.fn()

vi.mock('@/hermes', () => ({
  getHermesConfigRecord: (...args: unknown[]) => getHermesConfigRecord(...args),
  saveHermesConfig: (...args: unknown[]) => saveHermesConfig(...args)
}))
vi.mock('@/api/client', () => ({ getApiRequestConnection: () => 'local' }))

const { $worktreeDefaults, cachedWorktreeDefault, loadWorktreeDefault, saveWorktreeDefault, worktreeDefaultScope } =
  await import('./worktree-default')

describe('worktree default (config.yaml `worktree`)', () => {
  beforeEach(() => {
    $worktreeDefaults.set({})
    getHermesConfigRecord.mockReset()
    saveHermesConfig.mockReset()
    Object.assign(window, { hermesDesktop: {} })
  })

  it("reads each profile's own key, on the window's connection or the chat's", async () => {
    getHermesConfigRecord.mockImplementation(async (scope: unknown) => ({ worktree: scope === 'coder' }))
    const coder = worktreeDefaultScope(null, 'coder')

    await expect(loadWorktreeDefault(coder)).resolves.toBe(true)
    await expect(loadWorktreeDefault(worktreeDefaultScope(null, 'default'))).resolves.toBe(false)
    expect(cachedWorktreeDefault(coder)).toBe(true)

    expect(worktreeDefaultScope({ connectionId: 'local', profile: 'a' }, 'x')).toEqual({
      connectionId: '',
      profile: 'a'
    })
    expect(worktreeDefaultScope({ connectionId: 'vps', profile: 'a', targetProfile: 't' }, 'x')).toEqual({
      connectionId: 'vps',
      profile: 't'
    })
  })

  it('treats an unreadable config as off without caching it, so the next chat asks again', async () => {
    getHermesConfigRecord.mockRejectedValue(new Error('offline'))
    const scope = worktreeDefaultScope(null, 'default')

    await expect(loadWorktreeDefault(scope)).resolves.toBe(false)
    expect(cachedWorktreeDefault(scope)).toBeUndefined()
  })

  it('never lets a read that started before a save paint over it', async () => {
    const scope = worktreeDefaultScope(null, 'default')
    let answer: (record: object) => void = () => {}
    getHermesConfigRecord.mockReturnValue(new Promise(resolve => (answer = resolve)))
    saveHermesConfig.mockResolvedValue({ ok: true })

    const read = loadWorktreeDefault(scope)
    await saveWorktreeDefault(scope, true)
    answer({ worktree: false })

    await expect(read).resolves.toBe(true)
    expect(cachedWorktreeDefault(scope)).toBe(true)
  })

  it('saves a sparse patch at once and rolls back a failed save', async () => {
    const scope = worktreeDefaultScope(null, 'default')
    saveHermesConfig.mockResolvedValueOnce({ ok: true })

    await saveWorktreeDefault(scope, true)
    expect(saveHermesConfig).toHaveBeenCalledWith({ worktree: true }, 'default')
    expect(cachedWorktreeDefault(scope)).toBe(true)

    saveHermesConfig.mockRejectedValueOnce(new Error('read-only'))
    await expect(saveWorktreeDefault(scope, false)).rejects.toThrow('read-only')
    expect(cachedWorktreeDefault(scope)).toBe(true)
  })
})
