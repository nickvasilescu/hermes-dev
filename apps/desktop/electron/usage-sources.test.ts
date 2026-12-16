import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }))
vi.mock('./shell-path', () => ({ ensureLoginShellPath: vi.fn(async () => ({ applied: false, reason: 'unchanged' })) }))

const { antigravityOutcome, findExecutable, grokOutcome, readUsageSources } = await import('./usage-sources')

const run = (fields: Partial<{ code: null | number; stderr: string; stdout: string; timedOut: boolean }>) => ({
  code: 0,
  stderr: '',
  stdout: '',
  timedOut: false,
  ...fields
})

/** `agy usage --json` as Antigravity 1.5.28 prints it (descriptions trimmed). */
const AGY_USAGE = {
  conversation_id: '',
  status: 'SUCCESS',
  response: 'Gemini Models\tWeekly Limit Remaining\t78%\t2026-12-12T21:51:55Z\n',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.7807733416557312,
              reset_time: '2026-12-12T21:51:55Z'
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 1,
              reset_time: '2026-12-11T12:53:26Z'
            }
          ]
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.3942498564720154,
              reset_time: '2026-12-11T09:40:32Z'
            },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 }
          ]
        }
      ]
    }
  }
}

describe('antigravityOutcome', () => {
  it('reads each model group’s weekly and 5-hour windows as used percentages', () => {
    const outcome = antigravityOutcome(run({ stdout: JSON.stringify(AGY_USAGE) }))

    expect(outcome.status).toBe('ok')
    expect(outcome.groups.map(group => group.name)).toEqual(['Gemini Models', 'Claude and GPT models'])
    expect(
      outcome.groups[1].windows.map(window => [window.label, Math.round(window.usedPercent), window.resetsAt])
    ).toEqual([
      ['Weekly', 61, '2026-12-11T09:40:32Z'],
      // A full window has no reset yet.
      ['5-hour', 0, null]
    ])
  })

  it('passes on what Antigravity said when the read did not succeed', () => {
    const outcome = antigravityOutcome(run({ stdout: JSON.stringify({ status: 'ERROR', response: 'Not signed in.' }) }))

    expect(outcome).toEqual({ groups: [], message: 'Not signed in.', status: 'error' })
  })

  it('says it could not read an answer that is not JSON', () => {
    expect(antigravityOutcome(run({ stdout: 'Usage:\n  agy usage' })).status).toBe('error')
  })
})

describe('grokOutcome', () => {
  it('shows Grok’s own reason when it cannot report its plan from the shell route', () => {
    const outcome = grokOutcome(
      run({
        code: 1,
        stderr: "Error: `grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.\n"
      })
    )

    expect(outcome).toEqual({
      groups: [],
      message: "`grok usage` can't show your plan's usage here yet. Run /usage inside grok instead.",
      status: 'unavailable'
    })
  })

  it('reports a team-metered deployment without inventing numbers', () => {
    expect(grokOutcome(run({ stdout: 'Usage limits are managed by your team.\n' })).message).toBe(
      'Usage limits are managed by your team.'
    )
  })
})

describe.runIf(process.platform !== 'win32')('readUsageSources', () => {
  let bin: string
  let savedPath: string | undefined

  beforeEach(() => {
    bin = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-sources-'))
    savedPath = process.env.PATH
    process.env.PATH = bin
  })

  afterEach(() => {
    process.env.PATH = savedPath
    fs.rmSync(bin, { force: true, recursive: true })
  })

  const fakeCli = (name: string, script: string) => {
    const file = path.join(bin, name)
    fs.writeFileSync(file, `#!/bin/sh\n${script}\n`)
    fs.chmodSync(file, 0o755)

    return file
  }

  it('reads only the apps installed on PATH, through their real CLI, and caches the answer', async () => {
    const counter = path.join(bin, 'count')
    fs.writeFileSync(path.join(bin, 'agy.json'), JSON.stringify(AGY_USAGE))
    fakeCli('agy', `echo x >> '${counter}'; /bin/cat '${path.join(bin, 'agy.json')}'`)

    expect(findExecutable('agy')).toBe(path.join(bin, 'agy'))
    expect(findExecutable('grok')).toBeNull()

    const first = await readUsageSources({ force: true })

    expect(first.map(source => [source.id, source.status])).toEqual([['antigravity', 'ok']])
    expect(first[0].groups[0].windows[0].label).toBe('Weekly')

    await readUsageSources()
    expect(fs.readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(1)

    await readUsageSources({ force: true })
    expect(fs.readFileSync(counter, 'utf8').trim().split('\n')).toHaveLength(2)
  })

  it('shows an installed app that can only explain why it has no numbers', async () => {
    fakeCli('grok', `echo "Error: \\\`grok usage\\\` can't show your plan's usage here yet." >&2; exit 1`)

    const [grok] = await readUsageSources({ force: true })

    expect(grok).toMatchObject({ id: 'grok-build', name: 'Grok Build', status: 'unavailable' })
    expect(grok.message).toContain("can't show your plan's usage here yet")
  })
})
