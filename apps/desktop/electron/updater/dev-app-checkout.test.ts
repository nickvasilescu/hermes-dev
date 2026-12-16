import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import type { CheckoutStrategy } from './checkout'
import {
  type DevAppLauncher,
  devAppRun,
  devAppUpdateStrategy,
  type DevAppUpdateSummary,
  electronLauncher
} from './dev-app-checkout'

const dirs: string[] = []

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    fs.rmSync(dir, { force: true, recursive: true })
  }
})

function sourceStrategy(): CheckoutStrategy {
  return {
    mechanism: 'posix-handoff',
    check: vi.fn(async () => ({
      supported: true,
      mechanism: 'posix-handoff' as const,
      updateAvailable: true,
      behind: 1
    })),
    apply: vi.fn(async () => ({ ok: true, handedOff: true }))
  }
}

function fakeLauncher(summary: DevAppUpdateSummary | Error) {
  return {
    update: vi.fn(async (): Promise<DevAppUpdateSummary> => {
      if (summary instanceof Error) {
        throw summary
      }

      return summary
    }),
    restart: vi.fn<() => void>()
  } satisfies DevAppLauncher
}

function deps() {
  return { emitUpdateProgress: vi.fn(), markQuittingForHandoff: vi.fn(), rememberLog: vi.fn() }
}

describe('devAppRun', () => {
  it('tells Hermes Dev and its previews from every other run', () => {
    expect(devAppRun('/Applications/Hermes Dev.app/Contents/MacOS/Electron')).toBe('app')
    expect(
      devAppRun('/Users/me/Library/Application Support/Hermes Dev/Hermes Preview.app/Contents/MacOS/Electron')
    ).toBe('preview')
    expect(devAppRun('/Applications/Hermes Agent.app/Contents/MacOS/Hermes Agent')).toBeNull()
    expect(
      devAppRun('/Users/me/code/acme-web/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')
    ).toBeNull()
  })
})

describe('Update in Hermes Dev', () => {
  it('runs the dev app updater, never `hermes update`, and restarts when the updater was waiting on this window', async () => {
    const source = sourceStrategy()
    const launcher = fakeLauncher({ decision: 'deferred', status: 'updated' })
    const d = deps()

    const result = await devAppUpdateStrategy('app', source, launcher, d).apply()

    expect(source.apply).not.toHaveBeenCalled()
    expect(launcher.update).toHaveBeenCalledOnce()
    expect(d.markQuittingForHandoff).toHaveBeenCalledOnce()
    expect(launcher.restart).toHaveBeenCalledOnce()
    expect(result).toMatchObject({ ok: true, handedOff: true })
  })

  it('stays open when the update needs no restart', async () => {
    const launcher = fakeLauncher({ decision: 'none', status: 'updated' })

    const result = await devAppUpdateStrategy('app', sourceStrategy(), launcher, deps()).apply()

    expect(launcher.restart).not.toHaveBeenCalled()
    expect(result).toMatchObject({ ok: true, updateAvailable: false })
    expect(result.handedOff).toBeUndefined()
  })

  it.each([
    [
      { reason: 'checkout is on feat/x, not main', status: 'skipped' },
      "Hermes Dev didn't update: checkout is on feat/x, not main."
    ],
    [{ status: 'another update is running' }, 'Hermes Dev is already updating. Try again in a minute.'],
    [new Error('spawn ENOENT'), "Hermes Dev didn't update: its updater failed (spawn ENOENT)."]
  ])('reports why nothing changed and keeps the window (%o)', async (summary, message) => {
    const launcher = fakeLauncher(summary)
    const d = deps()

    const result = await devAppUpdateStrategy('app', sourceStrategy(), launcher, d).apply()

    expect(launcher.restart).not.toHaveBeenCalled()
    expect(d.markQuittingForHandoff).not.toHaveBeenCalled()
    expect(result).toMatchObject({ ok: false, message })
    expect(d.emitUpdateProgress).toHaveBeenLastCalledWith({ stage: 'error', message, percent: null })
  })

  it('still shows what origin/main has that the checkout lacks', async () => {
    const source = sourceStrategy()

    await expect(
      devAppUpdateStrategy('app', source, fakeLauncher({ status: 'current' }), deps()).check()
    ).resolves.toMatchObject({
      behind: 1,
      updateAvailable: true
    })
  })
})

describe('Update in a preview window', () => {
  it('never offers or runs an update', async () => {
    const source = sourceStrategy()
    const launcher = fakeLauncher({ decision: 'deferred', status: 'updated' })
    const strategy = devAppUpdateStrategy('preview', source, launcher, deps())

    await expect(strategy.check()).resolves.toMatchObject({ supported: false, reason: 'dev-app-preview' })
    await expect(strategy.apply()).resolves.toMatchObject({ ok: false, error: 'dev-app-preview' })
    expect(source.check).not.toHaveBeenCalled()
    expect(source.apply).not.toHaveBeenCalled()
    expect(launcher.update).not.toHaveBeenCalled()
  })
})

describe('electronLauncher', () => {
  function fakeScript(): { dir: string; script: string } {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-app-launcher-'))
    dirs.push(dir)
    const script = path.join(dir, 'dev-app.mjs')
    fs.writeFileSync(
      script,
      [
        "import fs from 'node:fs'",
        'const [command, ...args] = process.argv.slice(2)',
        'fs.writeFileSync(new URL(`./${command}.json`, import.meta.url), JSON.stringify({ args, node: process.env.ELECTRON_RUN_AS_NODE }))',
        "if (command === 'update') console.log(JSON.stringify({ decision: 'deferred', status: 'updated', changed: 3 }, null, 2))"
      ].join('\n')
    )

    return { dir, script }
  }

  async function waitForFile(file: string): Promise<string> {
    for (let i = 0; i < 100 && !fs.existsSync(file); i++) {
      await new Promise(resolve => setTimeout(resolve, 50))
    }

    return fs.readFileSync(file, 'utf8')
  }

  it('runs the launcher as Node and reads its summary', async () => {
    const { dir, script } = fakeScript()

    await expect(electronLauncher(script, process.execPath, false).update()).resolves.toMatchObject({
      decision: 'deferred',
      status: 'updated'
    })
    expect(JSON.parse(fs.readFileSync(path.join(dir, 'update.json'), 'utf8'))).toEqual({ args: [], node: '1' })
  })

  it('restarts in the renderer mode the window runs in', async () => {
    const { dir, script } = fakeScript()

    electronLauncher(script, process.execPath, true).restart()

    expect(JSON.parse(await waitForFile(path.join(dir, 'restart.json')))).toEqual({ args: ['--dev'], node: '1' })
  })

  it('fails when the launcher is missing', async () => {
    const missing = path.join(os.tmpdir(), 'no-such-dev-app', 'dev-app.mjs')

    await expect(electronLauncher(missing, process.execPath, false).update()).rejects.toThrow()
  })
})
