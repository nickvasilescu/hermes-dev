import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const check = (...args) =>
  spawnSync(process.execPath, [resolve(import.meta.dirname, 't3-client-source.mjs'), '--check', ...args], {
    encoding: 'utf8'
  })

test('the checked-in T3 source and its license are verifiable without a checkout', () => {
  const result = check()
  assert.equal(result.status, 0, result.stderr)
})

test('a different checkout cannot be mistaken for the pinned source', () => {
  const result = check(resolve(import.meta.dirname, '../..'))
  assert.equal(result.status, 1)
  assert.match(result.stderr, /Expected T3 revision/)
})

test('a minified renderer importing the adapter ships the upstream MIT notice', async () => {
  const root = resolve(import.meta.dirname, '../../apps/desktop')
  const require = createRequire(resolve(root, 'package.json'))
  const { build } = await import(pathToFileURL(require.resolve('vite')).href)
  const input = resolve(root, 'src/app/fork/t3-client/index.ts')
  const result = await build({
    root,
    configFile: false,
    envFile: false,
    logLevel: 'error',
    build: { write: false, minify: true, rolldownOptions: { input, preserveEntrySignatures: 'strict' } }
  })
  const files = [result].flat().flatMap(bundle => bundle.output)
  const notice = readFileSync(resolve(root, 'src/app/fork/t3-client/upstream/LICENSE.txt'))
  assert.ok(files.some(file => file.type === 'asset' && Buffer.from(file.source).equals(notice)))
})
