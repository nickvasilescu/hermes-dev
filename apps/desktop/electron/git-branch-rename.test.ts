import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import { ensureGitRepo, renameBranch } from './git-worktree-ops'

async function repoWithTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-rename-'))
  const git = (...args: string[]) => execFileSync('git', args, { cwd: dir }).toString().trim()

  await ensureGitRepo('git', dir)
  git('worktree', 'add', '-q', '-b', 'hermes/ab12cd34', '.worktrees/hermes-ab12cd34')

  const tree = path.join(dir, '.worktrees/hermes-ab12cd34')

  return { dir, git, tree, done: () => fs.rmSync(dir, { force: true, recursive: true }) }
}

test('renameBranch: renames the branch checked out in a linked worktree, in place', async () => {
  const { done, tree } = await repoWithTree()

  try {
    assert.deepEqual(await renameBranch(tree, 'hermes/ab12cd34', 'hermes/fix-login', 'git'), {
      branch: 'hermes/fix-login'
    })
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: tree }).toString().trim(), 'hermes/fix-login')
  } finally {
    done()
  }
})

test('renameBranch: a taken name gets the next free suffix', async () => {
  const { done, git, tree } = await repoWithTree()

  try {
    git('branch', 'hermes/fix-login')

    assert.deepEqual(await renameBranch(tree, 'hermes/ab12cd34', 'hermes/fix-login', 'git'), {
      branch: 'hermes/fix-login-2'
    })
  } finally {
    done()
  }
})

test('renameBranch: a pushed branch keeps its name', async () => {
  const { done, git, tree } = await repoWithTree()

  try {
    git('config', 'branch.hermes/ab12cd34.remote', '.')
    git('config', 'branch.hermes/ab12cd34.merge', 'refs/heads/hermes/ab12cd34')

    await assert.rejects(renameBranch(tree, 'hermes/ab12cd34', 'hermes/fix-login', 'git'), /already pushed/)
    assert.equal(execFileSync('git', ['branch', '--show-current'], { cwd: tree }).toString().trim(), 'hermes/ab12cd34')
  } finally {
    done()
  }
})
