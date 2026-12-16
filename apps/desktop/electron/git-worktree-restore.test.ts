import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import { ensureGitRepo, removeWorktree, restoreWorktree } from './git-worktree-ops'
import { lockReasonFromPorcelain, retainWorktree } from './worktree-setup'

// A chat's tree on its own branch, with one commit there, then removed the way the desktop removes
// a finished chat's tree (unlock its own lock, `git worktree remove`, branch kept).
async function removedChatTree() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-restore-')))
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd }).toString().trim()
  const tree = path.join(dir, '.worktrees', 'hermes-ab12cd34')

  await ensureGitRepo('git', dir)
  git(dir, 'worktree', 'add', '-q', '-b', 'hermes/fix-login', tree)
  fs.writeFileSync(path.join(tree, 'login.txt'), 'fixed\n')
  git(tree, 'add', 'login.txt')
  git(tree, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'fix login')
  await retainWorktree('git', dir, tree, '/h')
  await removeWorktree(dir, tree, {}, 'git')

  return { dir, git, tree, done: () => fs.rmSync(dir, { force: true, recursive: true }) }
}

test('restoreWorktree: puts the kept branch back at the same path, locked for the profile', async () => {
  const { dir, done, git, tree } = await removedChatTree()

  try {
    assert.ok(!fs.existsSync(tree))

    const result = await restoreWorktree(dir, tree, 'hermes/fix-login', { hermesHome: '/h', profile: 'omar' }, 'git')

    assert.deepEqual(result, { branch: 'hermes/fix-login', path: tree, restored: true, retained: true })
    assert.equal(git(tree, 'branch', '--show-current'), 'hermes/fix-login')
    assert.equal(fs.readFileSync(path.join(tree, 'login.txt'), 'utf8'), 'fixed\n')
    assert.equal(
      lockReasonFromPorcelain(git(dir, 'worktree', 'list', '--porcelain'), tree),
      `hermes session=desktop db=${path.join('/h', 'profiles', 'omar')}`
    )
  } finally {
    done()
  }
})

test('restoreWorktree: an existing folder or a deleted branch is left alone', async () => {
  const { dir, done, git, tree } = await removedChatTree()

  try {
    git(dir, 'branch', '-D', 'hermes/fix-login')

    assert.deepEqual(await restoreWorktree(dir, tree, 'hermes/fix-login', {}, 'git'), {
      branch: null,
      path: tree,
      restored: false,
      retained: false
    })
    assert.ok(!fs.existsSync(tree))

    fs.mkdirSync(tree, { recursive: true })
    assert.equal((await restoreWorktree(dir, tree, 'main', {}, 'git')).restored, false)
  } finally {
    done()
  }
})

test('restoreWorktree: a tree deleted by hand under our lock comes back', async () => {
  const { dir, done, git, tree } = await removedChatTree()

  try {
    git(dir, 'worktree', 'add', '-q', tree, 'hermes/fix-login')
    await retainWorktree('git', dir, tree, '/h')
    fs.rmSync(tree, { force: true, recursive: true })

    assert.equal((await restoreWorktree(dir, tree, 'hermes/fix-login', {}, 'git')).restored, true)
    assert.equal(git(tree, 'branch', '--show-current'), 'hermes/fix-login')
  } finally {
    done()
  }
})

test('restoreWorktree: refuses a path outside the repo .worktrees folder', async () => {
  const { dir, done } = await removedChatTree()

  try {
    await assert.rejects(
      restoreWorktree(dir, path.join(dir, 'elsewhere'), 'hermes/fix-login', {}, 'git'),
      /not a worktree folder/
    )
    await assert.rejects(
      restoreWorktree(dir, path.join(os.tmpdir(), '.worktrees', 'hermes-ab12cd34'), 'hermes/fix-login', {}, 'git'),
      /not a worktree folder|ENOENT/
    )
  } finally {
    done()
  }
})
