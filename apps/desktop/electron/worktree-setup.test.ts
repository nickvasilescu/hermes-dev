import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { test } from 'vitest'

import { addWorktree, removeWorktree } from './git-worktree-ops'
import { lockReasonFromPorcelain, profileHome, worktreeIncludeEntries } from './worktree-setup'

const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' })

function makeRepo(): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'wt-setup-')))

  git(dir, 'init', '-q', '-b', 'main')
  // A dir-only `node_modules/` ignore does not cover the symlinked copy: info/exclude must.
  fs.writeFileSync(path.join(dir, '.gitignore'), '.env\nnode_modules/\n.worktrees/\n')
  git(dir, 'add', '.gitignore')
  git(dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'root')
  fs.writeFileSync(path.join(dir, '.env'), 'TOKEN=1\n')
  fs.mkdirSync(path.join(dir, 'node_modules'))
  fs.writeFileSync(path.join(dir, '.worktreeinclude'), '# deps\n.env\nnode_modules\n../escape\n')

  return dir
}

const lockOf = (repo: string, tree: string) =>
  lockReasonFromPorcelain(git(repo, 'worktree', 'list', '--porcelain'), tree)

test('profileHome: default is the root, a named profile nests, odd names fall back', () => {
  assert.equal(profileHome('/h', 'default'), '/h')
  assert.equal(profileHome('/h', 'omar'), path.join('/h', 'profiles', 'omar'))
  assert.equal(profileHome('/h', '../etc'), '/h')
})

test('worktreeIncludeEntries: skips comments and blanks', () => {
  const repo = makeRepo()

  assert.deepEqual(worktreeIncludeEntries(repo), ['.env', 'node_modules', '../escape'])
})

test('addWorktree retain: includes land, the tree carries the desktop lock, remove drops it', async () => {
  const repo = makeRepo()
  const result = await addWorktree(
    repo,
    { branch: 'hermes/ab12', hermesHome: '/h', name: 'hermes-ab12', profile: 'omar', retain: true },
    'git'
  )

  assert.equal(result.retained, true)
  assert.equal(fs.readFileSync(path.join(result.path, '.env'), 'utf8'), 'TOKEN=1\n')
  assert.ok(fs.lstatSync(path.join(result.path, 'node_modules')).isSymbolicLink())
  assert.ok(!fs.existsSync(path.join(path.dirname(result.path), 'escape')))
  assert.equal(git(result.path, 'status', '--porcelain'), '')
  assert.equal(lockOf(repo, result.path), `hermes session=desktop db=${path.join('/h', 'profiles', 'omar')}`)

  await removeWorktree(repo, result.path, {}, 'git')
  assert.ok(!fs.existsSync(result.path))
})

test('addWorktree without retain stays unlocked; remove leaves a foreign lock refusing', async () => {
  const repo = makeRepo()
  const result = await addWorktree(repo, { branch: 'hermes/plain', name: 'plain' }, 'git')

  assert.equal(result.retained, false)
  assert.equal(lockOf(repo, result.path), null)

  git(repo, 'worktree', 'lock', '--reason', 'hermes pid=1', result.path)
  await assert.rejects(removeWorktree(repo, result.path, {}, 'git'))
  assert.ok(fs.existsSync(result.path))
})
