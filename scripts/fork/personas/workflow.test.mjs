import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { createServer } from 'node:net'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const bwrap = process.env.BWRAP_PATH ?? '/usr/bin/bwrap'
const here = fileURLToPath(new URL('.', import.meta.url))
const computerId = 'aaaaaaaa-1111-2222-3333-444444444444'
async function portForTest() {
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const port = listener.address().port
  listener.close()
  return port
}
async function eventually(probe) {
  const deadline = Date.now() + 12000
  do {
    const result = await probe()
    if (result) return result
    await delay(80)
  } while (Date.now() < deadline)
  assert.fail('Timed out waiting for service or job')
}

test(
  'MCP requester -> owner approval -> isolated real git worker -> retained result and worktree',
  {
    skip: process.platform !== 'linux' || !existsSync(bwrap),
    timeout: 30000
  },
  async t => {
    const home = mkdtempSync(join(tmpdir(), 'hc-'))
    const repo = join(home, 'source'),
      settings = join(home, '.config', 'hermes-computer')
    t.after(() => rmSync(home, { recursive: true, force: true }))
    mkdirSync(settings, { recursive: true, mode: 0o700 })
    mkdirSync(repo)
    const git = (...args) =>
      execFileSync('git', args, { cwd: repo, encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home } }).trim()
    git('init', '-q', '-b', 'main')
    writeFileSync(join(repo, 'hello.txt'), 'hello\n')
    git('add', 'hello.txt')
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit', '-qm', 'initial')
    const port = await portForTest()
    const config = {
      computerId,
      bwrap,
      port,
      projects: [{ name: 'Sample', id: 'sample', path: repo }],
      workers: [{ kind: 'check', id: 'check', name: 'Git check', bin: '/usr/bin/git', models: [] }]
    }
    writeFileSync(join(settings, 'service.json'), JSON.stringify(config), { mode: 0o600 })
    const options = { cwd: here, env: { HOME: home, PATH: '/usr/local/bin:/usr/bin:/bin' } }
    const daemon = spawn(process.execPath, ['main.mjs'], options)
    let diagnostic = ''
    daemon.stderr.on('data', chunk => {
      diagnostic += chunk
    })
    try {
      const admin = (action, input = {}) => {
        const reply = JSON.parse(
          execFileSync(process.execPath, ['admin.mjs'], {
            ...options,
            input: JSON.stringify({ computerId, action, input }) + '\n'
          })
        )
        assert.ok(reply.ok, reply.error)
        return reply.data
      }
      await eventually(() => {
        assert.equal(daemon.exitCode, null, diagnostic)
        return existsSync(join(home, '.local', 'state', 'hermes-computer', 'owner.sock'))
      })
      const { token, persona } = admin('create', { name: 'Pilot', projects: ['sample'], workers: ['check'] })
      async function call(name, args = {}) {
        const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', authorization: ['Bearer', token].join(' ') },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
        })
        const { result } = await response.json()
        assert.ok(!result.isError, result.content[0].text)
        return JSON.parse(result.content[0].text)
      }
      const job = await call('job_start', {
        worker: 'check',
        project: 'sample',
        title: 'Review',
        prompt: 'Check the workspace'
      })
      assert.equal(job.status, 'pending')
      assert.equal(job.personaId, persona.id)
      admin('approve', { id: job.id })
      const result = await eventually(async () => {
        const item = await call('job_check', { id: job.id })
        return ['succeeded', 'failed', 'stopped'].includes(item.status) && item
      })
      assert.equal(result.status, 'succeeded', JSON.stringify(result))
      const detail = admin('detail', { id: job.id })
      assert.ok(existsSync(join(detail.worktree, 'hello.txt')))
      assert.ok(detail.job.branch)
      assert.notEqual(detail.worktree, repo)
      assert.equal(git('branch', '--show-current'), 'main')
      assert.equal(git('status', '--porcelain'), '')
      assert.deepEqual(detail.files, [])
      admin('revoke', { id: persona.id })
    } finally {
      if (daemon.exitCode === null) {
        const exit = once(daemon, 'close')
        daemon.kill()
        await exit
      }
    }
  }
)
