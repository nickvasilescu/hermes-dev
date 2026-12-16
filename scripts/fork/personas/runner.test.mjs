import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const bwrap = process.env.BWRAP_PATH || '/usr/bin/bwrap'
const linux = { skip: process.platform !== 'linux' || (!process.env.BWRAP_PATH && !fs.existsSync(bwrap)) }
const check = { id: 'offline', name: 'Offline check', kind: 'check', bin: '/usr/bin/git', models: [] }
const job = (props = {}) => ({
  id: randomBytes(12).toString('hex'),
  project: 'p',
  worker: 'offline',
  model: '',
  prompt: 'ignored',
  ...props
})

async function fixture(t, options = {}) {
  const { createRunner } = await import('./runner.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'persona-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const stateDir = path.join(root, 'state')
  const repo = path.join(root, 'project')
  fs.mkdirSync(repo)
  const git = (...args) =>
    execFileSync('/usr/bin/git', args, {
      cwd: repo,
      encoding: 'utf8',
      env: { PATH: '/usr/bin', HOME: root, GIT_CONFIG_NOSYSTEM: '1' }
    }).trim()
  git('init', '--quiet', '--template=')
  fs.writeFileSync(path.join(repo, 'file'), 'original\n')
  git('add', 'file')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  const config = {
    stateDir,
    bwrap,
    projects: [{ id: 'p', name: 'Project', path: repo }],
    workers: [check],
    timeoutMs: 10_000,
    ...options
  }
  return { root, repo, git, config, runner: createRunner(config) }
}

function run(runner, task = job()) {
  const record = { ...task, output: '' }
  const handle = runner.start(task, ({ output = '', ...patch }) => {
    Object.assign(record, patch)
    record.output += output
  })
  return { ...handle, record }
}

test('offline check creates a real worktree from HEAD without running hooks, filters or prompt', linux, async t => {
  const { repo, root, git, runner } = await fixture(t)
  fs.writeFileSync(path.join(repo, '.gitattributes'), 'file filter=probe\n')
  git('add', '.gitattributes')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'attrs')
  fs.writeFileSync(path.join(repo, 'file'), 'private edit')
  const marker = path.join(root, 'unexpected')
  git('config', 'core.hooksPath', root)
  fs.writeFileSync(path.join(root, 'post-checkout'), `#!/bin/sh\ntouch ${marker}`, { mode: 0o700 })
  git('config', 'filter.probe.smudge', `touch ${marker}; cat`)
  assert.deepEqual(runner.catalog(), [{ id: 'offline', name: check.name, models: [], available: true }])
  const { done, record } = run(runner, job({ prompt: `touch ${marker}` }))
  assert.deepEqual(await done, {})
  assert.equal(fs.existsSync(marker), false)
  assert.equal(record.output.trim(), `## ${record.branch}`)
  assert.equal(fs.readFileSync(path.join(record.worktree, 'file'), 'utf8'), 'original\n')
  assert.equal(git('-C', record.worktree, 'branch', '--show-current'), record.branch)
  assert.equal(git('-C', record.worktree, 'status', '--short'), '')
  assert.equal(fs.readFileSync(path.join(repo, 'file'), 'utf8'), 'private edit')
})

test('inspection is bounded, includes untracked files and never follows link or job paths', linux, async t => {
  const { runner, repo, root } = await fixture(t)
  const { done, record } = run(runner)
  assert.deepEqual(await done, {})
  const tree = record.worktree
  fs.writeFileSync(path.join(tree, 'file'), 'update\n')
  fs.writeFileSync(path.join(tree, 'new file'), 'added\n')
  fs.writeFileSync(path.join(tree, '--stat'), 'tricky\n')
  const secret = path.join(root, 'private')
  fs.writeFileSync(secret, 'host-only-content')
  fs.symlinkSync(secret, path.join(tree, 'link'))
  const { files, diff } = await runner.inspect(record)
  assert.deepEqual(files, ['--stat', 'file', 'link', 'new file'])
  assert.match(diff, /-original\n\+update/)
  assert.match(diff, /\+added/)
  assert.doesNotMatch(diff, /host-only-content/)
  fs.writeFileSync(path.join(tree, 'large'), 'x'.repeat(2_000_000))
  const big = await runner.inspect(record)
  assert.ok(big.diff.length < 100_000 && big.diff.includes('truncated'))
  assert.deepEqual(await runner.inspect({ ...record, worktree: repo }), inspectionFailure)
  assert.deepEqual(await runner.inspect({ ...record, id: '../escape' }), inspectionFailure)
  fs.unlinkSync(path.join(tree, '.git'))
  fs.symlinkSync(secret, path.join(tree, '.git'))
  assert.deepEqual(await runner.inspect(record), inspectionFailure)
})

const inspectionFailure = { files: [], diff: '', inspectionError: 'Could not inspect this worktree' }

test('inspection distinguishes clean from unavailable and discards partial results on Git failure', linux, async t => {
  const { createRunner } = await import('./runner.mjs')
  const { runner, config, git, repo } = await fixture(t)
  const { done, record } = run(runner)
  assert.deepEqual(await done, {})
  assert.deepEqual(await runner.inspect(record), { files: [], diff: '' })
  // The index and name list can still succeed, but Git cannot render the diff without the base blob.
  fs.writeFileSync(path.join(record.worktree, 'file'), 'edited\n')
  const blob = git('rev-parse', 'HEAD:file')
  fs.unlinkSync(path.join(repo, '.git/objects', blob.slice(0, 2), blob.slice(2)))
  assert.deepEqual(await runner.inspect(record), inspectionFailure)
  const unavailable = createRunner({ ...config, bwrap: '/missing/bwrap' })
  assert.deepEqual(await unavailable.inspect(record), inspectionFailure)
})

test('inspection fails without exposing an unreadable untracked directory name', linux, async t => {
  const { runner } = await fixture(t)
  const { done, record } = run(runner)
  assert.deepEqual(await done, {})
  const dir = path.join(record.worktree, 'sensitive-directory-name')
  fs.mkdirSync(dir, { mode: 0o700 })
  fs.writeFileSync(path.join(dir, 'new'), 'untracked\n')
  fs.chmodSync(dir, 0)
  try {
    // Git can warn about the skipped directory but exit successfully with an empty diff.
    assert.deepEqual(await runner.inspect(record), inspectionFailure)
    assert.doesNotMatch(record.output, /sensitive-directory-name/)
  } finally {
    fs.chmodSync(dir, 0o700)
  }
  assert.deepEqual((await runner.inspect(record)).files, ['sensitive-directory-name/new'])
})

test('inspection still reports edits subject to Git line ending conversion', linux, async t => {
  const { runner } = await fixture(t)
  const { done, record } = run(runner)
  assert.deepEqual(await done, {})
  fs.writeFileSync(path.join(record.worktree, '.gitattributes'), 'file text eol=crlf\n')
  fs.writeFileSync(path.join(record.worktree, 'file'), 'edited\n')
  const changes = await runner.inspect(record)
  assert.deepEqual(changes.files, ['.gitattributes', 'file'])
  assert.match(changes.diff, /\+edited/)
})

test('a silent sandbox exit is not a clean inspection or a verified handoff', linux, async t => {
  const { createRunner } = await import('./runner.mjs')
  const { root, config } = await fixture(t)
  const sandbox = path.join(root, 'sandbox')
  fs.symlinkSync(bwrap, sandbox)
  const runner = createRunner({ ...config, bwrap: sandbox })
  const first = run(runner)
  assert.deepEqual(await first.done, {})
  // Simulate a launcher that drains stdin but exits zero without running the requested command.
  fs.unlinkSync(sandbox)
  fs.writeFileSync(sandbox, '#!/bin/sh\ncat >/dev/null\n', { mode: 0o700 })
  await t.test('inspection', async () => assert.deepEqual(await runner.inspect(first.record), inspectionFailure))
  await t.test('handoff', async () => assertBlocked(runner, config, first.record.id, check.id))
})

test('a chained worktree carries tracked and new changes without modifying its predecessor', linux, async t => {
  const { runner, git } = await fixture(t)
  const first = run(runner)
  assert.deepEqual(await first.done, {})
  fs.unlinkSync(path.join(first.record.worktree, 'file'))
  fs.writeFileSync(path.join(first.record.worktree, 'made'), 'ready\n')
  const next = run(runner, job({ baseJobId: first.record.id }))
  assert.deepEqual(await next.done, {})
  assert.notEqual(first.record.branch, next.record.branch)
  assert.equal(fs.existsSync(path.join(next.record.worktree, 'file')), false)
  fs.appendFileSync(path.join(next.record.worktree, 'made'), 'second\n')
  assert.equal(fs.readFileSync(path.join(first.record.worktree, 'made'), 'utf8'), 'ready\n')
  assert.match(next.record.output, /\?\? made/)
  assert.deepEqual((await runner.inspect(next.record)).files, ['file', 'made'])
  assert.equal(git('status', '--short'), '')
  assert.ok((await run(runner, job({ baseJobId: '../../outside' })).done).error)
})

async function localCLI(t, body, extra = {}) {
  const { root, config, repo } = await fixture(t)
  const bin = path.join(root, 'privateCLI')
  fs.writeFileSync(bin, `#!/usr/bin/env node\n${body}`, { mode: 0o700 })
  const worker = {
    id: 'test',
    kind: 'claude',
    name: 'Test CLI',
    bin,
    env: { ANTHROPIC_API_KEY: 'scoped-credential' },
    models: ['private-model']
  }
  const { createRunner } = await import('./runner.mjs')
  const runner = createRunner({ ...config, workers: [worker], ...extra })
  const task = job({ worker: 'test', model: 'private-model', prompt: `--not-a-switch\n${repo}` })
  return { root, runner, task, repo, worker, config }
}

test(
  'CLI sees only the assigned tree and scoped config; prompt goes by stdin; split secrets are masked',
  linux,
  async t => {
    const { runner, task, repo } = await localCLI(
      t,
      `
    const fs = require('node:fs'), assert = require('node:assert/strict')
    const [prompt, repo] = fs.readFileSync(0, 'utf8').split('\\n')
    assert.equal(prompt, '--not-a-switch')
    assert.equal(process.cwd(), '/work')
    assert.equal(fs.readFileSync('file', 'utf8'), 'original\\n')
    assert.equal(process.env.HOME, '/home/worker')
    assert.equal(process.env.TEST_OWNER_KEY, undefined)
    assert.equal(process.env.ANTHROPIC_MODEL, 'private-model')
    assert.equal(process.env.ANTHROPIC_API_KEY, 'scoped-credential')
    for (const p of [repo, '/objects', '/run/dbus', '/etc/passwd', '/home/worker/.ssh', '/tmp/.X11-unix']) {
      assert.equal(fs.existsSync(p), false)
    }
    assert.deepEqual(Object.keys(require('node:os').networkInterfaces()), ['lo'])
    assert.throws(() => fs.writeFileSync('.git', 'hijack'))
    for (const p of fs.readdirSync('/proc').filter(x => /^\\d+$/.test(x))) {
      assert.doesNotMatch(fs.readFileSync('/proc/'+p+'/cmdline', 'utf8'), /private-model|scoped-credential|--not-a-switch/)
    }
    assert.ok(process.argv.includes('-p'))
    assert.doesNotMatch(process.argv.join(' '), /bypass|skip-permissions|always-approve|yolo/)
    fs.writeFileSync('file', 'worker update\\n')
    fs.writeFileSync('made', 'new work\\nscoped-credential\\n')
    process.stdout.write('ok: scoped-')
    setTimeout(() => process.stdout.write('credential private-model\\n'), 40)
    process.stderr.write('err: scoped-credential\\n')
  `
    )
    process.env.TEST_OWNER_KEY = 'owner-secret'
    t.after(() => {
      delete process.env.TEST_OWNER_KEY
    })
    const { done, record } = run(runner, task)
    const result = await done
    assert.deepEqual(result, {}, record.output)
    assert.match(record.output, /ok: /)
    assert.match(record.output, /err: /)
    const changes = await runner.inspect(record)
    assert.deepEqual(changes.files, ['file', 'made'])
    assert.match(changes.diff, /\+worker update/)
    assert.doesNotMatch(
      JSON.stringify([result, record.output, changes]),
      /private-model|scoped-credential|owner-secret/
    )
    assert.equal(fs.readFileSync(path.join(repo, 'file'), 'utf8'), 'original\n')
  }
)

test('overflowing stdout and stderr lines never expose a credential suffix and recover at LF', linux, async t => {
  const { runner, task } = await localCLI(
    t,
    `
    const secret = process.env.ANTHROPIC_API_KEY
    const line = ('x'.repeat(65537 - 'scoped-'.length) + secret).padEnd(131073, 'y')
    process.stdout.write(line)
    process.stderr.write(line)
    setTimeout(() => process.stdout.write('\\nnext: ' + secret + '\\n'), 80)
  `
  )
  const { done, record } = run(runner, task)
  assert.deepEqual(await done, {})
  assert.ok(!record.output.includes('credential'), record.output.slice(0, 50))
  assert.match(record.output, /line truncated/)
  assert.match(record.output, /next: \[redacted\]/)
})

test('inspection never returns a partial credential at either byte cap', linux, async t => {
  const { runner, task, worker } = await localCLI(t, '')
  const { done, record } = run(runner, task)
  assert.deepEqual(await done, {})
  const secret = worker.env.ANTHROPIC_API_KEY
  const file = path.join(record.worktree, 'file')
  fs.writeFileSync(file, 'measure\n')
  const offset = (await runner.inspect(record)).diff.indexOf('measure')
  assert.ok(offset > 0)
  fs.writeFileSync(file, 'x'.repeat(65536 - offset - 8) + secret + '\n')
  const { diff } = await runner.inspect(record)
  assert.match(diff, /truncated/)

  fs.writeFileSync(file, 'original\n')
  // 128 names plus NULs leave 128 bytes in the name list, cutting into the last key.
  for (let i = 0; i < 128; i++) fs.writeFileSync(path.join(record.worktree, String(i).padEnd(254, 'x')), '')
  fs.writeFileSync(path.join(record.worktree, 'z'.repeat(120) + secret), '')
  const changes = await runner.inspect(record)
  assert.ok(changes.files.length >= 128)
  assert.ok(!diff.includes('scoped-'), diff.slice(-60))
  assert.ok(!changes.files.some(name => name.includes('scoped-')), changes.files.at(-1))
})

test('oversized offline status cannot start with the tail of a credential', linux, async t => {
  const { createRunner } = await import('./runner.mjs')
  const { config, worker } = await localCLI(t, '')
  const runner = createRunner({ ...config, workers: [check, worker] })
  let status = ''
  const { done } = runner.start(job(), ({ worktree, output }) => {
    if (output) status += output
    if (!worktree) return
    fs.writeFileSync(path.join(worktree, 'a-' + worker.env.ANTHROPIC_API_KEY), '')
    // Leave precisely the credential suffix within the final 128 KiB of Git's output.
    for (let i = 0; i < 512; i++) {
      const length = i === 0 ? 252 - 'credential\n'.length : 252
      fs.writeFileSync(path.join(worktree, `b${i}`.padEnd(length, 'x')), '')
    }
  })
  assert.deepEqual(await done, {})
  assert.ok(status.length <= 131072 && status.includes('?? b'))
  assert.ok(!status.includes('credential'), status.slice(0, 50))
})

test('CLI adapters dispatch fixed one-shot flags and private model settings, not model arguments', linux, async t => {
  const { createRunner } = await import('./runner.mjs')
  const { config, task, worker } = await localCLI(
    t,
    `
    const fs = require('node:fs'), assert = require('node:assert/strict'), env = process.env
    const args = process.argv.slice(2)
    assert.doesNotMatch(args.join(' '), /bypass|skip-permissions|always-approve|yolo|private-model|--not-a-switch/)
    let model
    if (args[0] === 'exec') {
      assert.ok(args.includes('workspace-write'))
      const git = (...args) => require('node:child_process').execFileSync('/usr/bin/git', args, { encoding: 'utf8' }).trim()
      assert.equal(git('rev-parse', '--show-toplevel'), '/work')
      assert.equal(git('remote'), '')
      assert.ok(git('rev-parse', '--absolute-git-dir').startsWith('/tmp/'))
      model = fs.readFileSync(env.CODEX_HOME + '/config.toml', 'utf8')
    } else if (args[0] === 'chat') {
      assert.ok(args.includes('--query-file'))
      model = env.HERMES_MODEL
    } else if (args[0] === 'run') {
      model = JSON.parse(env.OPENCODE_CONFIG_CONTENT).model
    } else if (args.includes('--no-auto-update')) {
      assert.match(fs.readFileSync('/tmp/prompt', 'utf8'), /^--not-a-switch/)
      model = env.GROK_DEFAULT_MODEL
    } else {
      model = env.GEMINI_MODEL
    }
    assert.match(model, /private-model/)
    console.log('accepted')
  `
  )
  for (const kind of ['codex', 'gemini', 'hermes', 'grok', 'opencode']) {
    const runner = createRunner({ ...config, workers: [{ ...worker, kind, env: {} }] })
    const { done, record } = run(runner, job({ ...task, id: job().id }))
    assert.deepEqual(await done, {}, `${kind}: ${record.output}`)
    assert.match(record.output, /accepted/)
  }
})

const wait = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(predicate) {
  for (let n = 0; n < 150; n++) {
    if (predicate()) return
    await wait(30)
  }
  assert.fail('worker did not signal readiness')
}

const heartbeat = `
  const { spawn } = require('node:child_process')
  const sub = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{}); setInterval(() => require('fs').appendFileSync('heartbeat','.'), 15)"], { stdio: 'inherit' })
  process.on('SIGTERM', () => {})
  console.log('started')
  setTimeout(() => process.exit(42), 6000)
`

test('pause, resume, stop control the whole group, even when stopped from pause', linux, async t => {
  const { runner, task } = await localCLI(t, heartbeat)
  const handle = run(runner, task)
  t.after(() => handle.stop?.())
  assert.equal(typeof handle.pause, 'function')
  const count = () =>
    handle.record.worktree &&
    fs.statSync(path.join(handle.record.worktree, 'heartbeat'), { throwIfNoEntry: false })?.size
  await until(() => count() > 2)
  handle.pause()
  await wait(50)
  const paused = count()
  await wait(150)
  assert.equal(count(), paused)
  handle.resume()
  await until(() => count() > paused)
  handle.pause()
  handle.stop()
  assert.match((await handle.done).error, /stopped/i)
  handle.resume()
  handle.stop()
  const stopped = count()
  await wait(150)
  assert.equal(count(), stopped)
  assert.match(handle.record.output, /started/)
})

test(
  'an immediate stop never starts work, and the deadline kills a paused job without discarding output',
  linux,
  async t => {
    const { runner, task } = await localCLI(t, heartbeat, { timeoutMs: 1500 })
    const early = run(runner, job({ worker: 'test' }))
    early.stop()
    assert.match((await early.done).error, /stopped/i)
    assert.equal(early.record.worktree, undefined)
    const handle = run(runner, task)
    await until(() => handle.record.output.includes('started'))
    handle.pause()
    const timer = setTimeout(handle.stop, 3000)
    const result = await handle.done
    clearTimeout(timer)
    assert.match(result.error, /timed out/i)
    assert.match(handle.record.output, /started/)
  }
)

test('failed preparation rolls back only its own worktree and ref', linux, async t => {
  const { runner, git } = await fixture(t)
  const first = run(runner)
  assert.deepEqual(await first.done, {})
  const last = git('worktree', 'list', '--porcelain')
  const refs = git('branch', '--list')
  fs.unlinkSync(path.join(first.record.worktree, '.git'))
  fs.symlinkSync('/dev/null', path.join(first.record.worktree, '.git'))
  const second = run(runner, job({ baseJobId: first.record.id }))
  assert.ok((await second.done).error)
  assert.equal(git('branch', '--list'), refs)
  assert.equal(git('worktree', 'list', '--porcelain'), last)
})

test(
  'provider proxy rejects private and unapproved destinations, host loopback is unreachable and socket is removed',
  linux,
  async t => {
    const { createServer } = await import('node:net')
    let touched = false
    const host = createServer(socket => {
      touched = true
      socket.destroy()
    })
    await new Promise(resolve => host.listen(0, '127.0.0.1', resolve))
    t.after(() => host.close())
    const { runner, task } = await localCLI(
      t,
      `
    const net = require('node:net'), assert = require('node:assert/strict')
    const proxy = new URL(process.env.HTTPS_PROXY)
    const blocked = target => new Promise((resolve, reject) => {
      const client = net.connect(Number(proxy.port), proxy.hostname, () => {
        client.write('CONNECT ' + target + ' HTTP/1.1\\r\\nHost: ' + target + '\\r\\n\\r\\n')
      })
      client.once('error', reject)
      client.once('data', chunk => { assert.match(chunk.toString(), /403/); client.destroy(); resolve() })
    })
    const direct = net.connect(${host.address().port}, '127.0.0.1', () => assert.fail('host reachable'))
    direct.on('error', async error => {
      assert.equal(error.code, 'ECONNREFUSED')
      await blocked('127.0.0.1:443')
      await blocked('api.anthropic.com.evil.invalid:443')
      await blocked('api.openai.com:443')
      await blocked('api.anthropic.com:8080')
      console.log('blocked')
    })
  `
    )
    const { done, record } = run(runner, task)
    assert.deepEqual(await done, {}, record.output)
    assert.equal(touched, false)
    assert.match(record.output, /blocked/)
    assert.equal(fs.existsSync(path.join(record.worktree, '..', 'provider.sock')), false)
  }
)

test('missing or non-sandbox executables, unknown models and host environment overrides fail closed', async t => {
  const { createRunner } = await import('./runner.mjs')
  const { config } = await fixture(t)
  for (const binary of ['/missing/bwrap', '/usr/bin/true']) {
    const runner = createRunner({ ...config, bwrap: binary })
    assert.equal(runner.catalog()[0].available, false)
    assert.ok((await run(runner).done).error)
  }
  assert.equal(fs.existsSync(config.stateDir), false)
})

test('rejects unsafe worker definitions and repository redirections, without creating branches', linux, async t => {
  const { createRunner } = await import('./runner.mjs')
  const { config, git, root, repo } = await fixture(t)
  for (const worker of [
    { ...check, kind: 'custom' },
    { ...check, bin: '/bin/sh' },
    { ...check, env: { PATH: root } },
    { ...check, kind: 'claude', bin: '/not/installed' },
    { ...check, kind: 'claude', env: { NODE_OPTIONS: '--help' } },
    { ...check, kind: 'claude', models: ['--dangerous'] },
    { ...check, kind: 'claude', env: null }
  ]) {
    const runner = createRunner({ ...config, workers: [worker] })
    assert.equal(runner.catalog()[0].available, false)
    assert.ok((await run(runner).done).error)
  }
  const runner = createRunner(config)
  assert.ok((await run(runner, job({ model: 'unknown' })).done).error)
  assert.ok((await run(runner, job({ id: '../out' })).done).error)
  const mirror = path.join(root, 'other')
  fs.mkdirSync(mirror)
  fs.symlinkSync(path.join(repo, '.git'), path.join(mirror, '.git'))
  const redirected = createRunner({ ...config, projects: [{ id: 'p', path: mirror }] })
  assert.ok((await run(redirected).done).error)
  assert.equal(git('branch', '--list', 'personas/*'), '')
})

async function assertBlocked(runner, config, baseJobId, worker) {
  const { record, done } = run(runner, job({ worker, baseJobId }))
  const result = await done
  assert.deepEqual(result, { error: 'Isolated job failed' })
  assert.equal(record.output, '')
  assert.equal(record.worktree, undefined)
  assert.equal(fs.existsSync(path.join(config.stateDir, 'worktrees', record.id)), false)
}

test('credentials left by a worker are masked for review and block both CLI and offline successors', linux, async t => {
  const { createRunner } = await import('./runner.mjs')
  const { config, task, worker } = await localCLI(
    t,
    `
    const secret = process.env.ANTHROPIC_API_KEY
    if (secret) require('fs').writeFileSync('log-' + secret, secret + '\\n')
    else console.log('successor started')
  `
  )
  const successor = { ...worker, id: 'second', env: {} }
  const runner = createRunner({ ...config, workers: [worker, check, successor] })
  const first = run(runner, task)
  assert.deepEqual(await first.done, {})
  const changes = await runner.inspect(first.record)
  assert.doesNotMatch(JSON.stringify(changes), /scoped-credential/)
  assert.match(changes.diff, /redacted/)
  await assertBlocked(runner, config, task.id, successor.id)
  await assertBlocked(runner, config, task.id, check.id)
  assert.deepEqual(await runner.inspect(first.record), changes)
})

test('handoff checks raw paths and bytes, rejects irregular entries and checks the final checkout', linux, async t => {
  const { createRunner } = await import('./runner.mjs')
  const { config, worker } = await localCLI(t, `console.log('successor started')`)
  const secret = worker.env.ANTHROPIC_API_KEY
  const successor = { ...worker, id: 'second', env: {} }
  const extra = { ...worker, id: 'extra', kind: 'codex', env: { OPENAI_API_KEY: 'Id:', CODEX_API_KEY: 'scoped/path' } }
  const runner = createRunner({ ...config, workers: [worker, check, successor, extra] })
  const first = run(runner)
  assert.deepEqual(await first.done, {})
  const tree = path.join(first.record.worktree, 'handoff')
  const target = path.join(tree, 'payload')
  const cases = {
    binary: () =>
      fs.writeFileSync(target, Buffer.concat([Buffer.alloc(65532), Buffer.from(secret), Buffer.from([0xff])])),
    'non-UTF8 name': () =>
      fs.writeFileSync(Buffer.concat([Buffer.from(target), Buffer.from([0xff]), Buffer.from(secret)]), 'ok'),
    'nested path': () => {
      fs.mkdirSync(path.join(tree, 'scoped'))
      fs.writeFileSync(path.join(tree, 'scoped/path'), 'ok')
    },
    symlink: () => fs.symlinkSync('/absent/' + secret, target),
    'hard link': () => fs.linkSync(path.join(first.record.worktree, 'file'), target),
    fifo: () => execFileSync('/usr/bin/mkfifo', [target]),
    'Git expansion': () => {
      fs.writeFileSync(path.join(tree, '.gitattributes'), 'payload ident\n')
      fs.writeFileSync(target, '$Id$\n')
    }
  }
  for (const [name, write] of Object.entries(cases)) {
    await t.test(name, async t => {
      fs.mkdirSync(tree)
      t.after(() => fs.rmSync(tree, { recursive: true }))
      write()
      await assertBlocked(runner, config, first.record.id, successor.id)
    })
  }
  fs.mkdirSync(tree)
  fs.writeFileSync(target, Buffer.alloc(65536))
  const clean = run(runner, job({ worker: successor.id, baseJobId: first.record.id }))
  assert.deepEqual(await clean.done, {})
  assert.match(clean.record.output, /successor started/)
})

test(
  'parallel jobs cannot read sibling trees; CLI failures retain their own work and cleaned-up output',
  linux,
  async t => {
    const { runner, task } = await localCLI(
      t,
      `
    const fs = require('node:fs')
    const input = fs.readFileSync(0, 'utf8')
    fs.writeFileSync('output', input)
    setTimeout(() => {
      if (fs.existsSync('/work/../worktrees') || fs.existsSync('/work/../work1')) process.exit(17)
      console.log(fs.readFileSync('output', 'utf8'))
      process.exitCode = input === 'failure' ? 19 : 0
    }, 80)
  `
    )
    const good = run(runner, { ...task, prompt: 'success' })
    const bad = run(runner, { ...task, id: job().id, prompt: 'failure' })
    const [a, b] = await Promise.all([good.done, bad.done])
    assert.deepEqual(a, {})
    assert.match(b.error, /19/)
    assert.notEqual(good.record.worktree, bad.record.worktree)
    assert.equal(good.record.output.trim(), 'success')
    assert.equal(bad.record.output.trim(), 'failure')
    assert.match((await runner.inspect(bad.record)).diff, /\+failure/)
  }
)
