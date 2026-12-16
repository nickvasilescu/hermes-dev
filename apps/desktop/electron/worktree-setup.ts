// After the desktop makes a worktree: bring in the gitignored files the agent needs
// (`.worktreeinclude`, as `hermes -w` does) and lock the tree for the chats that use it, so
// the stale-worktree sweep keeps it while a chat with history works there (the same
// `hermes session=… db=…` lock a retained `--tui -w` tree carries; see
// hermes_cli/worktree_ops.py `_worktree_lock_is_live`).

import fs from 'node:fs'
import path from 'node:path'

import { execGit } from './no-console-git'

const PROFILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

/** `<hermesHome>` for the default profile, `<hermesHome>/profiles/<name>` otherwise. */
export function profileHome(hermesHome: string, profile: null | string | undefined): string {
  const name = typeof profile === 'string' ? profile.trim() : ''

  return name && name !== 'default' && PROFILE_NAME_RE.test(name) ? path.join(hermesHome, 'profiles', name) : hermesHome
}

/** Non-blank, non-comment lines of `<root>/.worktreeinclude` (empty when absent). */
export function worktreeIncludeEntries(root: string): string[] {
  let text: string

  try {
    text = fs.readFileSync(path.join(root, '.worktreeinclude'), 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return []
  }

  return text
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !line.startsWith('#'))
}

const within = (child: string, parent: string) => {
  const rel = path.relative(parent, child)

  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** Copy listed files and symlink listed folders from the main checkout into the new tree.
 *  Entries that resolve outside either root are skipped. Best effort: returns what landed. */
export function copyWorktreeIncludes(root: string, tree: string): string[] {
  const copied: string[] = []
  const rootReal = fs.realpathSync(root)
  const treeReal = fs.realpathSync(tree)

  for (const entry of worktreeIncludeEntries(root)) {
    const src = path.resolve(rootReal, entry)
    const dst = path.resolve(treeReal, entry)

    if (!within(src, rootReal) || !within(dst, treeReal) || src === rootReal) {
      continue
    }

    try {
      const stat = fs.statSync(src)

      fs.mkdirSync(path.dirname(dst), { recursive: true })

      if (stat.isFile()) {
        fs.copyFileSync(src, dst)
        copied.push(entry)
      } else if (stat.isDirectory() && !fs.existsSync(dst)) {
        fs.symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir')
        copied.push(entry)
      }
    } catch {
      // Missing source or a failed link: the tree is still usable without it.
    }
  }

  return copied
}

/** Keep what `.worktreeinclude` brought in out of the tree's `git status` (a `node_modules`
 *  symlink escapes a dir-only `node_modules/` ignore), so neither the agent's `git add -A` nor a
 *  clean-tree check sees it. Only entries git doesn't already ignore are added, to the repo's
 *  local `info/exclude` (never a tracked file). */
export async function excludeIncludes(gitBin: string, tree: string, entries: string[]): Promise<string[]> {
  const run = (args: string[]) => execGit(gitBin, args, { cwd: tree, timeoutMs: 15_000 }).catch(() => null)
  const missing: string[] = []

  for (const entry of entries) {
    const check = await run(['check-ignore', '-q', '--no-index', '--', entry])

    if (check?.code === 1) {
      missing.push(entry)
    }
  }

  const where = missing.length ? await run(['rev-parse', '--path-format=absolute', '--git-path', 'info/exclude']) : null
  const file = where?.code === 0 ? where.stdout.trim() : ''

  if (!file) {
    return []
  }

  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const lines = missing.map(entry => `/${entry.replace(/^\/+|\/+$/g, '')}`)
    fs.appendFileSync(file, `\n# hermes worktree includes\n${lines.join('\n')}\n`)
  } catch {
    return []
  }

  return missing
}

export const DESKTOP_LOCK_PREFIX = 'hermes session=desktop '

/** Lock the tree for chats of `home`'s profile; true when git took the lock. */
export async function retainWorktree(gitBin: string, root: string, tree: string, home: string): Promise<boolean> {
  const result = await execGit(gitBin, ['worktree', 'lock', '--reason', `${DESKTOP_LOCK_PREFIX}db=${home}`, tree], {
    cwd: root,
    timeoutMs: 15_000
  }).catch(() => null)

  return result?.code === 0
}

const realOrSelf = (target: string) => {
  try {
    return fs.realpathSync(target)
  } catch {
    return path.resolve(target)
  }
}

/** The lock reason of `tree` from `git worktree list --porcelain` (null when unlocked or unknown). */
export function lockReasonFromPorcelain(porcelain: string, tree: string): null | string {
  const want = realOrSelf(tree)
  let current: null | string = null

  for (const line of porcelain.split('\n')) {
    if (line.startsWith('worktree ')) {
      current = realOrSelf(line.slice(9).trim())
    } else if (current === want && line.startsWith('locked')) {
      return line.slice(6).trim()
    }
  }

  return null
}

/** `git worktree remove` refuses a locked tree. Drop only the desktop's own retain lock: a
 *  running `hermes -w` session's lock must keep refusing. */
export async function releaseWorktree(gitBin: string, root: string, tree: string): Promise<void> {
  const list = await execGit(gitBin, ['worktree', 'list', '--porcelain'], { cwd: root, timeoutMs: 15_000 }).catch(
    () => null
  )
  const reason = list?.code === 0 ? lockReasonFromPorcelain(list.stdout, tree) : null

  if (reason?.startsWith(DESKTOP_LOCK_PREFIX)) {
    await execGit(gitBin, ['worktree', 'unlock', tree], { cwd: root, timeoutMs: 15_000 }).catch(() => null)
  }
}

export interface PrepareWorktreeOptions {
  /** HERMES_HOME of this machine; with it the tree is locked for `profile`'s chats. */
  hermesHome?: string
  profile?: null | string
}

/** Everything a fresh desktop worktree gets before a chat starts in it. */
export async function prepareWorktree(
  gitBin: string,
  root: string,
  tree: string,
  options: PrepareWorktreeOptions
): Promise<{ included: string[]; retained: boolean }> {
  if (path.resolve(tree) === path.resolve(root)) {
    return { included: [], retained: false }
  }

  const included = copyWorktreeIncludes(root, tree)

  await excludeIncludes(gitBin, tree, included)
  const retained = options.hermesHome
    ? await retainWorktree(gitBin, root, tree, profileHome(options.hermesHome, options.profile))
    : false

  return { included, retained }
}
