import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import { ensureGitRepo } from './git-worktree-ops'
import { readSetupScript, setupStatus, startSetupScript } from './worktree-setup-script'

async function repoWithTree(setup?: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-setup-'))

  await ensureGitRepo('git', dir)

  if (setup !== undefined) {
    fs.writeFileSync(path.join(dir, '.worktreesetup'), setup)
  }

  execFileSync('git', ['worktree', 'add', '-q', '-b', 'hermes/ab12cd34', '.worktrees/hermes-ab12cd34'], { cwd: dir })

  return {
    dir,
    done: () => fs.rmSync(dir, { force: true, recursive: true }),
    tree: path.join(dir, '.worktrees/hermes-ab12cd34')
  }
}

const until = async (check: () => boolean) => {
  const started = Date.now()

  while (!check() && Date.now() - started < 10_000) {
    await new Promise(resolve => setTimeout(resolve, 50))
  }
}

test('readSetupScript: commands only count, and a "# hermes: wait" line makes it blocking', async () => {
  const { dir, done } = await repoWithTree('# just a comment\n\n')

  try {
    assert.equal(readSetupScript(dir), null)
    fs.writeFileSync(path.join(dir, '.worktreesetup'), '# hermes: wait\necho hi\n')
    assert.deepEqual(readSetupScript(dir), { script: '# hermes: wait\necho hi', wait: true })
  } finally {
    done()
  }
})

test('startSetupScript: runs in the tree in the background, logging outside the working tree', async () => {
  const { dir, done, tree } = await repoWithTree('echo "$HERMES_WORKTREE" > made-by-setup.txt\n')

  try {
    const started = await startSetupScript('git', dir, tree, 'echo "$HERMES_WORKTREE" > made-by-setup.txt')

    assert.equal(started?.state, 'running')
    await until(() => setupStatus(tree)?.state !== 'running')

    assert.equal(setupStatus(tree)?.state, 'ok')
    assert.equal(fs.readFileSync(path.join(tree, 'made-by-setup.txt'), 'utf8').trim(), tree)
    assert.ok(!setupStatus(tree)!.log.startsWith(tree + path.sep), 'log must not sit in the working tree')
  } finally {
    done()
  }
})

test('startSetupScript: waits when asked, reports failure, and never runs text that was not approved', async () => {
  const { dir, done, tree } = await repoWithTree('# hermes: wait\nexit 3\n')

  try {
    assert.equal(await startSetupScript('git', dir, tree, 'echo something else'), null)

    const result = await startSetupScript('git', dir, tree, '# hermes: wait\nexit 3')

    assert.equal(result?.state, 'failed')
    assert.equal(result?.code, 3)
  } finally {
    done()
  }
})
