// "Update branch" behind the ship control: bring a PR's branch up to date with its base by rebasing,
// and, after a squash merge, restack it. A squash lands a PR's commits on the base as ONE new
// commit, so a branch that still carries the originals conflicts with itself. When gh names a merged
// PR whose head is in this branch's history but not in the base's, only the commits after that head
// are replayed onto the base. Conflicts abort the rebase (the checkout is left as it was) and are
// reported, not thrown, so the renderer can hand them to the agent. Mirrored by
// hermes_cli/web_git_ship.py (`ship_update_branch`); contract: same result shape.

import type { SimpleGit } from 'simple-git'

import { defaultBranchName, gitFor, githubRepoOf, requireGit, runGh } from './git-review-ops'
import { resolveRequestedPathForIpc } from './hardening'

const ERR_TAIL_CHARS = 600
const MERGED_PR_LOOKBACK = 50
const OID = /^[0-9a-f]{7,40}$/i

export interface ShipUpdateResult {
  status: 'conflicts' | 'up-to-date' | 'updated'
  base: string
  restackedFrom: null | number
  dropped: number
  replayed: number
  pushed: boolean
  conflicts: string[]
}

const tail = (text: string) => text.trim().slice(-ERR_TAIL_CHARS)

async function quiet<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work
  } catch {
    return null
  }
}

// simple-git resolves a non-zero exit that prints nothing (`merge-base --is-ancestor`,
// `rev-parse --verify --quiet`), so these checks read output, never the exit code.
const output = async (git: SimpleGit, args: string[]) => String((await quiet(git.raw(args))) ?? '').trim()

const resolves = async (git: SimpleGit, ref: string) =>
  Boolean(await output(git, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]))

async function isAncestor(git: SimpleGit, ancestor: string, of: string): Promise<boolean> {
  const commit = await output(git, ['rev-parse', '--verify', '--quiet', `${ancestor}^{commit}`])

  return Boolean(commit) && (await output(git, ['merge-base', ancestor, of])) === commit
}

const count = async (git: SimpleGit, range: string) =>
  Number(String((await quiet(git.raw(['rev-list', '--count', range]))) ?? '').trim()) || 0

async function checkedOutBranch(git: SimpleGit): Promise<string> {
  const head = String((await quiet(git.raw(['rev-parse', '--abbrev-ref', 'HEAD']))) ?? '').trim()

  if (!head || head === 'HEAD') {
    throw new Error('Check out a branch before updating it')
  }

  return head
}

async function requireClean(git: SimpleGit): Promise<void> {
  const dirty = String(
    (await quiet(git.raw(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no']))) ?? ''
  ).trim()

  if (dirty) {
    throw new Error('Commit or stash your changes before updating the branch')
  }
}

async function baseBranchFor(git: SimpleGit, requested: string | undefined): Promise<string> {
  const given = requested?.trim()

  if (given) {
    if (given.startsWith('-') || !(await output(git, ['check-ref-format', '--branch', given]))) {
      throw new Error('Invalid base branch')
    }

    return given
  }

  const fallback = await defaultBranchName(git)

  if (!fallback) {
    throw new Error('No base branch to update from')
  }

  return fallback
}

/** The ref to rebase onto: the freshly fetched remote copy when there is one, else the local branch. */
async function baseRefFor(git: SimpleGit, base: string): Promise<string> {
  const remotes = String((await quiet(git.raw(['remote']))) ?? '').split(/\s+/)

  if (remotes.includes('origin')) {
    await quiet(git.raw(['fetch', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`]))

    if (await resolves(git, `refs/remotes/origin/${base}`)) {
      return `origin/${base}`
    }
  }

  if (await resolves(git, `refs/heads/${base}`)) {
    return base
  }

  throw new Error(`Base branch ${base} not found`)
}

interface RestackPoint {
  number: number
  oid: string
}

async function mergedPrs(cwd: string, git: SimpleGit, base: string, ghBin: null | string): Promise<RestackPoint[]> {
  const repo = githubRepoOf(String((await quiet(git.raw(['config', '--get', 'remote.origin.url']))) ?? ''))

  if (!repo) {
    return []
  }

  const args = ['pr', 'list', '--repo', repo, '--state', 'merged', '--base', base]
  const listed = await runGh(
    [...args, '--limit', String(MERGED_PR_LOOKBACK), '--json', 'number,headRefOid'],
    cwd,
    ghBin
  )

  if (!listed.ok) {
    return []
  }

  try {
    const rows: unknown = JSON.parse(listed.stdout)

    return (Array.isArray(rows) ? rows : [])
      .map(row => ({ number: Number(row?.number) || 0, oid: String(row?.headRefOid ?? '') }))
      .filter(row => OID.test(row.oid))
  } catch {
    return []
  }
}

/** The deepest merged-PR head this branch carries that the base does not: squash- or rebase-landed. */
async function restackPoint(
  cwd: string,
  git: SimpleGit,
  base: string,
  baseRef: string,
  ghBin: null | string
): Promise<null | RestackPoint> {
  let best: null | (RestackPoint & { depth: number }) = null

  for (const pr of await mergedPrs(cwd, git, base, ghBin)) {
    if (!(await isAncestor(git, pr.oid, 'HEAD')) || (await isAncestor(git, pr.oid, baseRef))) {
      continue
    }

    const depth = await count(git, pr.oid)

    if (!best || depth > best.depth) {
      best = { ...pr, depth }
    }
  }

  return best && { number: best.number, oid: best.oid }
}

/** Run the rebase; on failure abort it and report the conflicted paths (empty = not a conflict). */
async function rebase(git: SimpleGit, args: string[]): Promise<string[] | null> {
  try {
    // Non-interactive: a plain rebase opens no editor, and a conflict stops it with an error.
    await git.raw(['rebase', ...args])

    return null
  } catch (err) {
    const conflicted = String((await quiet(git.raw(['diff', '--name-only', '--diff-filter=U']))) ?? '')
      .split('\n')
      .map(line => line.trim())
      .filter(Boolean)

    await quiet(git.raw(['rebase', '--abort']))

    if (conflicted.length === 0) {
      throw new Error(tail(err instanceof Error ? err.message : String(err)) || 'git rebase failed')
    }

    return conflicted
  }
}

/** Force-push (with lease) only to the branch's own copy on origin. A branch created from
 *  `origin/main` tracks main: rewriting that would rewrite the base, so it stays local. */
async function pushRebased(git: SimpleGit, branch: string): Promise<boolean> {
  if ((await output(git, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'])) !== `origin/${branch}`) {
    return false
  }

  try {
    await git.raw(['push', '--force-with-lease', 'origin', `refs/heads/${branch}:refs/heads/${branch}`])
  } catch (err) {
    throw new Error(`git push failed: ${tail(err instanceof Error ? err.message : String(err))}`)
  }

  return true
}

export async function shipUpdateBranch(
  repoPath: string,
  options: { base?: string } | undefined,
  gitBin: null | string,
  ghBin: null | string
): Promise<ShipUpdateResult> {
  const cwd = resolveRequestedPathForIpc(repoPath, { purpose: 'Ship update branch' })
  const git = gitFor(cwd, requireGit(gitBin))

  const branch = await checkedOutBranch(git)

  await requireClean(git)

  const base = await baseBranchFor(git, options?.base)
  const baseRef = await baseRefFor(git, base)
  const result: ShipUpdateResult = {
    base: baseRef,
    conflicts: [],
    dropped: 0,
    pushed: false,
    replayed: 0,
    restackedFrom: null,
    status: 'up-to-date'
  }

  if (await isAncestor(git, baseRef, 'HEAD')) {
    return result
  }

  const point = await restackPoint(cwd, git, base, baseRef, ghBin)

  result.restackedFrom = point?.number ?? null
  result.dropped = point ? await count(git, `${baseRef}..${point.oid}`) : 0
  result.replayed = await count(git, `${point?.oid ?? baseRef}..HEAD`)

  const conflicts = await rebase(git, point ? ['--onto', baseRef, point.oid] : [baseRef])

  if (conflicts) {
    return { ...result, conflicts, status: 'conflicts' }
  }

  return { ...result, pushed: await pushRebased(git, branch), status: 'updated' }
}
