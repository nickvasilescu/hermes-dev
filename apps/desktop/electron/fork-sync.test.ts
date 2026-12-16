import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: { getAppPath: () => '/nowhere', isPackaged: true }, ipcMain: { handle: vi.fn() } }))

const { forkRepoRoot, isDevAppRun, needsRestart, readSyncState, restartScript } = await import('./fork-sync')

const dirs: string[] = []

function fakeCheckout({ fork = true } = {}): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fork-sync-'))
  dirs.push(root)
  fs.mkdirSync(path.join(root, '.git', 'fork-sync'), { recursive: true })
  fs.mkdirSync(path.join(root, 'apps', 'desktop'), { recursive: true })

  if (fork) {
    fs.mkdirSync(path.join(root, 'scripts', 'fork'), { recursive: true })
    fs.writeFileSync(path.join(root, 'scripts', 'fork', 'upstream-sync.mjs'), '')
  }

  return root
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true })
  }
})

describe('forkRepoRoot', () => {
  it('finds the fork checkout two levels above apps/desktop in a dev run', () => {
    const root = fakeCheckout()

    expect(forkRepoRoot(path.join(root, 'apps', 'desktop'), false)).toBe(root)
  })

  it('is null for packaged builds and for checkouts without the fork sync script', () => {
    const fork = fakeCheckout()
    const plain = fakeCheckout({ fork: false })

    expect(forkRepoRoot(path.join(fork, 'apps', 'desktop'), true)).toBeNull()
    expect(forkRepoRoot(path.join(plain, 'apps', 'desktop'), false)).toBeNull()
  })
})

describe('needsRestart', () => {
  it('flags main-process, dependency and build-config changes, not renderer edits in HMR mode', () => {
    expect(needsRestart(['apps/desktop/src/app/chat/x.tsx', 'hermes_cli/web_git.py'])).toBe(false)
    expect(needsRestart(['apps/desktop/electron/main.ts'])).toBe(true)
    expect(needsRestart(['pnpm-lock.yaml'])).toBe(true)
    expect(needsRestart(['apps/desktop/package.json'])).toBe(true)
    expect(needsRestart(['apps/desktop/vite.config.ts'])).toBe(true)
  })

  it('also flags renderer and shared edits when running a production-built renderer', () => {
    expect(needsRestart(['apps/desktop/src/app/chat/x.tsx'], true)).toBe(true)
    expect(needsRestart(['apps/desktop/index.html'], true)).toBe(true)
    expect(needsRestart(['apps/shared/src/client.ts'], true)).toBe(true)
    expect(needsRestart(['hermes_cli/web_git.py'], true)).toBe(false)
  })
})

describe('readSyncState', () => {
  it('reads the sync script state and falls back to idle', () => {
    const root = fakeCheckout()

    expect(readSyncState(root)).toEqual({ phase: null, reason: null, state: 'idle', updatedAt: null })

    fs.writeFileSync(
      path.join(root, '.git', 'fork-sync', 'state.json'),
      JSON.stringify({ phase: 'tests', state: 'running', updatedAt: '2026-12-10T00:00:00Z' })
    )

    expect(readSyncState(root)).toEqual({
      phase: 'tests',
      reason: null,
      state: 'running',
      updatedAt: '2026-12-10T00:00:00Z'
    })
  })
})

describe('restartScript', () => {
  it('waits for the old dev server port, then starts pnpm dev in the desktop dir', () => {
    const line = restartScript("/Users/me/code/o'brien/apps/desktop", 5174)

    expect(line).toContain('lsof -nP -iTCP:5174 -sTCP:LISTEN')
    expect(line).toContain("cd '/Users/me/code/o'\\''brien/apps/desktop' && exec pnpm run dev")
    // Valid shell: parses without running anything.
    expect(() => execFileSync('/bin/sh', ['-n', '-c', line])).not.toThrow()
  })

  it('brings Hermes Dev back through dev-app.mjs, never as a second plain dev Electron', () => {
    const line = restartScript('/Users/me/code/acme/apps/desktop', 5174, true)

    expect(line).toContain("cd '/Users/me/code/acme/apps/desktop' && exec node ../../scripts/fork/dev-app.mjs start")
    expect(line).not.toContain('pnpm run dev')
    expect(() => execFileSync('/bin/sh', ['-n', '-c', line])).not.toThrow()
  })
})

describe('isDevAppRun', () => {
  it('is true only for the Hermes Dev bundle running a checkout that has dev-app.mjs', () => {
    const root = fakeCheckout()
    const bundled = '/Applications/Hermes Dev.app/Contents/MacOS/Electron'

    expect(isDevAppRun(bundled, root)).toBe(false)
    fs.writeFileSync(path.join(root, 'scripts', 'fork', 'dev-app.mjs'), '')
    expect(isDevAppRun(bundled, root)).toBe(true)
    expect(isDevAppRun('/repo/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron', root)).toBe(false)
  })
})
