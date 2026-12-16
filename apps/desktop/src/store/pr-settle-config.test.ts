// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

const getHermesConfigRecord = vi.fn()
const saveHermesConfig = vi.fn()

vi.mock('@/hermes', () => ({
  getHermesConfigRecord: (...args: unknown[]) => getHermesConfigRecord(...args),
  saveHermesConfig: (...args: unknown[]) => saveHermesConfig(...args)
}))
vi.mock('@/api/client', () => ({ getApiRequestConnection: () => null }))

const {
  $prSettleConfigs,
  loadPrSettleConfig,
  prSettleScopeKey,
  prSettleScopeOfRow,
  resetPrSettleConfigForTests,
  savePrSettleRule
} = await import('./pr-settle-config')

const scope = { connectionId: '', profile: 'default' }
const key = prSettleScopeKey(scope)

beforeEach(() => {
  resetPrSettleConfigForTests()
  getHermesConfigRecord.mockReset()
  saveHermesConfig.mockReset().mockResolvedValue({ ok: true })
  Object.assign(window, { hermesDesktop: {} })
})

describe('PR settle config', () => {
  it('reads the sparse config and treats absent keys as their defaults', async () => {
    getHermesConfigRecord.mockResolvedValue({ sessions: { retention_days: 30 } })

    await loadPrSettleConfig(scope)

    expect(getHermesConfigRecord).toHaveBeenCalledWith('default', { includeDefaults: false })
    expect($prSettleConfigs.get()[key]).toEqual({ keepChatsWithPr: false, settleOnPrClose: true })
  })

  it('writes one rule as a sparse sessions patch', async () => {
    await savePrSettleRule(scope, 'keepChatsWithPr', true)

    expect(saveHermesConfig).toHaveBeenCalledWith({ sessions: { keep_chats_with_pr: true } }, 'default')
    expect($prSettleConfigs.get()[key]).toEqual({ keepChatsWithPr: true, settleOnPrClose: true })
  })

  it('never lets a read that started before a save paint the old value back', async () => {
    let answer: (record: unknown) => void = () => undefined
    getHermesConfigRecord.mockReturnValue(new Promise(resolve => (answer = resolve)))

    const read = loadPrSettleConfig(scope)
    await savePrSettleRule(scope, 'settleOnPrClose', false)
    answer({ sessions: { settle_on_pr_close: true } })
    await read

    expect($prSettleConfigs.get()[key]?.settleOnPrClose).toBe(false)
  })

  it('rolls a failed save back', async () => {
    saveHermesConfig.mockRejectedValue(new Error('offline'))

    await expect(savePrSettleRule(scope, 'settleOnPrClose', false)).rejects.toThrow('offline')
    expect($prSettleConfigs.get()[key]).toBeUndefined()
  })

  it('scopes a chat by its own connection and profile', () => {
    expect(prSettleScopeOfRow({ connection_id: 'local', profile: 'coder' })).toEqual({
      connectionId: '',
      profile: 'coder'
    })
    expect(prSettleScopeOfRow({ connection_id: 'vps', profile: undefined })).toEqual({
      connectionId: 'vps',
      profile: 'default'
    })
  })
})
