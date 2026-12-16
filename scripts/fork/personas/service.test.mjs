import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'

const computerId = 'aaaaaaaa-1111-2222-3333-444444444444'
const script = fileURLToPath(new URL('./admin.mjs', import.meta.url))
async function bridge(home, action, input = {}) {
  const child = spawn(process.execPath, [script], { env: { HOME: home } })
  let result = ''
  child.stdout.on('data', data => {
    result += data
  })
  child.stdin.end(JSON.stringify({ computerId, action, input }) + '\n')
  const [code] = await once(child, 'close')
  assert.equal(code, 0)
  return JSON.parse(result)
}
test(
  'private owner bridge can enroll on one computer; duplicate listener cannot disturb it',
  { skip: process.platform !== 'linux' },
  async t => {
    const home = mkdtempSync(join(tmpdir(), 'hc-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const { serve } = await import('./service.mjs')
    const stateDir = join(home, '.local', 'state', 'hermes-computer')
    const config = { stateDir, computerId, port: 0, host: '127.0.0.1', projects: [] }
    const runner = { catalog: () => [] }
    const service = await serve(config, runner)
    t.after(service.close)
    await assert.rejects(serve(config, runner))
    assert.equal(statSync(join(stateDir, 'owner.sock')).mode & 0o077, 0)
    const response = await bridge(home, 'create', { name: 'Agent', projects: [], workers: [] })
    assert.equal(response.data.persona.name, 'Agent')
    const view = await bridge(home, 'snapshot')
    assert.equal(view.data.personas.length, 1)
    assert.equal((await bridge(home, 'bad')).ok, false)
  }
)

test(
  'published service exposes MCP only and binds the URL to both credential offers',
  { skip: process.platform !== 'linux' },
  async t => {
    const home = mkdtempSync(join(tmpdir(), 'hc-'))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const { serve } = await import('./service.mjs')
    const stateDir = join(home, '.local', 'state', 'hermes-computer')
    const endpoint = 'https://desk-ab12.orgo.dev/mcp'
    const service = await serve(
      { stateDir, computerId, port: 0, host: '127.0.0.1', projects: [], endpoint },
      { catalog: () => [] }
    )
    t.after(service.close)
    const { data } = await bridge(home, 'create', { name: 'Agent', projects: [], workers: [] })
    const post = path =>
      fetch(`http://127.0.0.1:${service.port}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: ['Bearer', data.token].join(' ') },
        body: JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 })
      })
    assert.equal((await post('/mcp')).status, 200)
    for (const path of ['/v1/desk_status', '/', '/mcp?x=1']) assert.equal((await post(path)).status, 404)
    assert.equal(data.endpoint, endpoint)
    const rotated = await bridge(home, 'rotate', { id: data.persona.id })
    assert.equal(rotated.data.endpoint, endpoint)
    assert.equal((await post('/mcp')).status, 401)
  }
)
