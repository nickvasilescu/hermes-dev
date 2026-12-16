// Git + gh ops behind the chat header's ship control (T3-style git actions): one status read that
// the renderer's next-step logic consumes, and the mutations it chains (pull, branch, PR, merge,
// ready, publish). Reads degrade to null/empty; mutations reject with git's or gh's own words so
// the renderer can toast them. Mirrored for remote gateways by hermes_cli/web_git_ship.py.

import type { SimpleGit } from 'simple-git'

import { NO_DRIVER_DIFF_FLAGS } from './git-repo-programs'
import { capText, defaultBranchName, gitFor, githubRepoOf, readGitFor, requireGit, runGh } from './git-review-ops'
import { shipUpdateBranch } from './git-ship-update'
import { resolveRequestedPathForIpc } from './hardening'

const PR_CONTEXT_COMMITS_MAX_CHARS = 20_000
const PR_CONTEXT_DIFF_MAX_CHARS = 60_000
const ERR_TAIL_CHARS = 600

const PR_VIEW_FIELDS = [
  'number',
  'url',
  'title',
  'state',
  'isDraft',
  'baseRefName',
  'headRefName',
  'mergeable',
  'reviewDecision',
  'additions',
  'deletions',
  'changedFiles',
  'statusCheckRollup',
  'autoMergeRequest'
].join(',')

type CheckState = 'failure' | 'pending' | 'skipped' | 'success'

interface RollupItem {
  // CheckRun
  name?: string
  status?: string
  conclusion?: string
  detailsUrl?: string
  // StatusContext
  context?: string
  state?: string
  targetUrl?: string
}

const STATUS_CONTEXT_STATES: Record<string, CheckState> = {
  EXPECTED: 'pending',
  PENDING: 'pending',
  SUCCESS: 'success'
}

const CHECK_RUN_CONCLUSIONS: Record<string, CheckState> = {
  NEUTRAL: 'success',
  SKIPPED: 'skipped',
  SUCCESS: 'success'
}

function checkItem(item: RollupItem) {
  if (item.context !== undefined) {
    return {
      name: String(item.context),
      state: STATUS_CONTEXT_STATES[String(item.state)] ?? 'failure',
      url: String(item.targetUrl || '')
    }
  }

  const state: CheckState =
    item.status !== 'COMPLETED' ? 'pending' : (CHECK_RUN_CONCLUSIONS[String(item.conclusion)] ?? 'failure')

  return { name: String(item.name || ''), state, url: String(item.detailsUrl || '') }
}

/** gh's `statusCheckRollup` list → per-check states plus the rollup the UI badges. */
export function mapChecks(rollup: unknown) {
  const items = (Array.isArray(rollup) ? rollup : []).filter(Boolean).map(checkItem)
  const count = (state: CheckState) => items.filter(item => item.state === state).length
  const passed = count('success')
  const failed = count('failure')
  const pending = count('pending')
  const state = failed > 0 ? 'failure' : pending > 0 ? 'pending' : passed > 0 ? 'success' : 'none'

  return { failed, items, passed, pending, state }
}

const MERGEABLE: Record<string, 'conflicting' | 'mergeable'> = { CONFLICTING: 'conflicting', MERGEABLE: 'mergeable' }

const REVIEW_DECISIONS: Record<string, 'approved' | 'changes_requested' | 'review_required'> = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes_requested',
  REVIEW_REQUIRED: 'review_required'
}

const PR_STATES: Record<string, 'closed' | 'merged' | 'open'> = { CLOSED: 'closed', MERGED: 'merged', OPEN: 'open' }

/** `gh pr view --json …` → HermesShipPr. */
export function mapPr(raw: Record<string, unknown>) {
  return {
    additions: Number(raw.additions) || 0,
    autoMerge: Boolean(raw.autoMergeRequest),
    baseBranch: String(raw.baseRefName || ''),
    changedFiles: Number(raw.changedFiles) || 0,
    checks: mapChecks(raw.statusCheckRollup),
    deletions: Number(raw.deletions) || 0,
    draft: Boolean(raw.isDraft),
    headBranch: String(raw.headRefName || ''),
    mergeable: MERGEABLE[String(raw.mergeable)] ?? 'unknown',
    number: Number(raw.number) || 0,
    reviewDecision: REVIEW_DECISIONS[String(raw.reviewDecision)] ?? 'none',
    state: PR_STATES[String(raw.state)] ?? 'open',
    title: String(raw.title || ''),
    url: String(raw.url || '')
  }
}

export type ShipMergeMethod = 'merge' | 'rebase' | 'squash'

const MERGE_METHODS = new Set<ShipMergeMethod>(['merge', 'rebase', 'squash'])

/** Never `--delete-branch`: gh would then switch and delete the LOCAL branch, which fails in a worktree.
 *  `auto` arms GitHub's auto-merge: the PR merges by itself once its required checks pass. */
export function mergeArgs(number: number, method: ShipMergeMethod, repoArgs: string[] = [], auto = false): string[] {
  if (!MERGE_METHODS.has(method)) {
    throw new Error(`Unknown merge method: ${method}`)
  }

  return ['pr', 'merge', String(number), ...repoArgs, `--${method}`, ...(auto ? ['--auto'] : [])]
}

export function createPrArgs(
  branch: string,
  options: { title?: string; body?: string; draft?: boolean; base?: string },
  repoArgs: string[] = []
): string[] {
  const title = options.title?.trim()
  const args = ['pr', 'create', ...repoArgs, '--head', branch]

  args.push(...(title ? ['--title', title, '--body', options.body ?? ''] : ['--fill']))

  if (options.draft) {
    args.push('--draft')
  }

  if (options.base?.trim()) {
    args.push('--base', options.base.trim())
  }

  return args
}

const tail = (text: string) => text.trim().slice(-ERR_TAIL_CHARS)

function gitError(err: unknown, fallback: string): Error {
  const message = err instanceof Error ? err.message : String(err || '')

  return new Error(tail(message) || fallback)
}

/** gh's own repo pick prefers an `upstream` remote, so in a fork every PR command would act on the
 *  PARENT repo (a public PR on someone else's project). Pin gh to the repo the branch pushes to. */
async function pushRepoArgs(git: SimpleGit): Promise<string[]> {
  const url = String((await quiet(git.raw(['config', '--get', 'remote.origin.url']))) ?? '')
  const repo = githubRepoOf(url)

  return repo ? ['--repo', repo] : []
}

function cwdFor(repoPath: string, purpose: string): string {
  return resolveRequestedPathForIpc(repoPath, { purpose })
}

async function quiet<T>(work: Promise<T>): Promise<T | null> {
  try {
    return await work
  } catch {
    return null
  }
}

async function upstreamCounts(git: SimpleGit, upstream: null | string): Promise<{ ahead: number; behind: number }> {
  if (!upstream) {
    return { ahead: 0, behind: 0 }
  }

  const out = (await quiet(git.raw(['rev-list', '--left-right', '--count', 'HEAD...@{u}']))) ?? ''
  const [ahead, behind] = String(out).trim().split(/\s+/).map(Number)

  return { ahead: ahead || 0, behind: behind || 0 }
}

// simple-git resolves a non-zero exit that prints nothing, so a missing ref reads as empty output.
async function refExists(git: SimpleGit, ref: string): Promise<boolean> {
  return Boolean(String((await quiet(git.raw(['rev-parse', '--verify', '--quiet', ref]))) ?? '').trim())
}

/** The ref the default branch is compared through: the remote copy when it exists, else the local. */
async function defaultRef(git: SimpleGit, defaultBranch: null | string): Promise<null | string> {
  if (!defaultBranch) {
    return null
  }

  return (await refExists(git, `refs/remotes/origin/${defaultBranch}`)) ? `origin/${defaultBranch}` : defaultBranch
}

async function aheadOfDefault(git: SimpleGit, branch: null | string, defaultBranch: null | string): Promise<number> {
  const ref = branch && branch !== defaultBranch ? await defaultRef(git, defaultBranch) : null

  if (!ref) {
    return 0
  }

  return Number(String((await quiet(git.raw(['rev-list', '--count', `${ref}..HEAD`]))) ?? '').trim()) || 0
}

const BASE_FETCH_EVERY_MS = 5 * 60_000
const baseFetchedAt = new Map<string, number>()

/** Keep `origin/<base>` fresh enough to tell a PR fell behind, at most once per 5 minutes per repo. */
async function fetchBaseThrottled(git: SimpleGit, base: string): Promise<void> {
  const root = String((await quiet(git.raw(['rev-parse', '--git-common-dir']))) ?? '').trim()
  const key = `${root}\u0000${base}`

  if (Date.now() - (baseFetchedAt.get(key) ?? 0) < BASE_FETCH_EVERY_MS) {
    return
  }

  baseFetchedAt.set(key, Date.now())
  await fetchBase(git, base)
}

const fetchBase = (git: SimpleGit, base: string) =>
  quiet(git.raw(['fetch', 'origin', `+refs/heads/${base}:refs/remotes/origin/${base}`]))

/** Commits on the base (the PR's, else the default branch) that HEAD lacks. */
async function behindBase(git: SimpleGit, branch: null | string, base: null | string, fetch: boolean): Promise<number> {
  if (!branch || !base || branch === base) {
    return 0
  }

  if (fetch) {
    await fetchBaseThrottled(git, base)
  }

  const ref = await defaultRef(git, base)

  return Number(String((await quiet(git.raw(['rev-list', '--count', `HEAD..${ref}`]))) ?? '').trim()) || 0
}

async function currentPr(
  cwd: string,
  git: SimpleGit,
  ghBin: null | string,
  branch: null | string,
  defaultBranch: null | string
) {
  if (!branch || branch === defaultBranch) {
    return null
  }

  const view = await runGh(['pr', 'view', branch, ...(await pushRepoArgs(git)), '--json', PR_VIEW_FIELDS], cwd, ghBin)

  if (!view.ok) {
    return null
  }

  try {
    const raw = JSON.parse(view.stdout)

    return raw?.url ? mapPr(raw) : null
  } catch {
    return null
  }
}

async function shipStatus(repoPath: string, gitBin: null | string, ghBin: null | string) {
  if (gitBin === null) {
    return null
  }

  const cwd = await quiet(Promise.resolve().then(() => cwdFor(repoPath, 'Ship status')))
  const git = cwd ? (await quiet(readGitFor(cwd, gitBin)))?.git : null

  if (!cwd || !git || (await quiet(git.raw(['rev-parse', '--is-inside-work-tree']))) === null) {
    return null
  }

  const head = String((await quiet(git.raw(['rev-parse', '--abbrev-ref', 'HEAD']))) ?? '').trim()
  const branch = head && head !== 'HEAD' ? head : null
  const defaultBranch = await defaultBranchName(git)
  const upstreamRaw = await quiet(git.raw(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']))
  const upstream = String(upstreamRaw ?? '').trim() || null
  const remotes = String((await quiet(git.raw(['remote']))) ?? '').split(/\s+/)
  const porcelain = String(
    (await quiet(git.raw(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal']))) ?? ''
  )
  const auth = await runGh(['auth', 'status'], cwd, ghBin)
  const hasOrigin = remotes.includes('origin')
  const pr = auth.ok ? await currentPr(cwd, git, ghBin, branch, defaultBranch) : null
  const base = pr?.baseBranch || defaultBranch

  return {
    ...(await upstreamCounts(git, upstream)),
    aheadOfDefault: await aheadOfDefault(git, branch, defaultBranch),
    behindBase: await behindBase(git, branch, base, hasOrigin && pr?.state === 'open'),
    branch,
    changed: porcelain.split('\n').filter(line => line.trim()).length,
    defaultBranch,
    ghReady: auth.ok,
    hasOrigin,
    pr,
    upstream
  }
}

async function shipPull(repoPath: string, gitBin: null | string) {
  const git = gitFor(cwdFor(repoPath, 'Ship pull'), requireGit(gitBin))

  try {
    await git.raw(['pull', '--ff-only'])
  } catch (err) {
    throw gitError(err, 'git pull failed')
  }

  return { ok: true }
}

async function shipCreateBranch(repoPath: string, branch: string, gitBin: null | string) {
  const git = gitFor(cwdFor(repoPath, 'Ship create branch'), requireGit(gitBin))
  const name = String(branch || '').trim()

  if (!name || (await quiet(git.raw(['check-ref-format', '--branch', name]))) === null) {
    throw new Error('Invalid branch name')
  }

  try {
    await git.raw(['switch', '-c', name])
  } catch (err) {
    throw gitError(err, 'git switch failed')
  }

  return { branch: name }
}

async function pushBranch(git: SimpleGit, branch: string) {
  const upstream = await quiet(git.raw(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']))

  try {
    await git.raw(upstream ? ['push'] : ['push', '-u', 'origin', branch])
  } catch (err) {
    throw gitError(err, 'git push failed')
  }
}

async function currentBranch(git: SimpleGit): Promise<string> {
  const head = String((await quiet(git.raw(['rev-parse', '--abbrev-ref', 'HEAD']))) ?? '').trim()

  if (!head || head === 'HEAD') {
    throw new Error('Check out a branch before opening a pull request')
  }

  return head
}

async function shipCreatePr(
  repoPath: string,
  options: { title?: string; body?: string; draft?: boolean; base?: string },
  gitBin: null | string,
  ghBin: null | string
) {
  const cwd = cwdFor(repoPath, 'Ship create PR')
  const git = gitFor(cwd, requireGit(gitBin))
  const branch = await currentBranch(git)

  await pushBranch(git, branch)

  const created = await runGh(createPrArgs(branch, options || {}, await pushRepoArgs(git)), cwd, ghBin)

  if (!created.ok) {
    throw new Error(`gh pr create failed: ${tail(created.stderr) || 'is gh installed and authenticated?'}`)
  }

  const url = created.stdout.trim().split('\n').filter(Boolean).pop() || ''

  return { number: Number(url.match(/\/pull\/(\d+)/)?.[1]) || 0, url }
}

async function deleteRemoteHead(cwd: string, git: SimpleGit, number: number, ghBin: null | string): Promise<boolean> {
  const head = await runGh(
    ['pr', 'view', String(number), ...(await pushRepoArgs(git)), '--json', 'headRefName', '-q', '.headRefName'],
    cwd,
    ghBin
  )
  const branch = head.ok ? head.stdout.trim() : ''

  return Boolean(branch) && (await quiet(git.raw(['push', 'origin', '--delete', branch]))) !== null
}

async function shipMergePr(
  repoPath: string,
  options: { number: number; method: ShipMergeMethod; deleteBranch: boolean; auto?: boolean },
  gitBin: null | string,
  ghBin: null | string
) {
  const cwd = cwdFor(repoPath, 'Ship merge PR')
  const git = gitFor(cwd, requireGit(gitBin))
  const auto = options?.auto === true
  const args = mergeArgs(Number(options?.number), options?.method, await pushRepoArgs(git), auto)
  const merged = await runGh(args, cwd, ghBin)

  if (!merged.ok) {
    throw new Error(`gh pr merge failed: ${tail(merged.stderr) || 'is gh installed and authenticated?'}`)
  }

  // Armed, not merged: there is no branch to delete yet.
  if (auto) {
    return { autoMerge: true, branchDeleted: false, merged: false }
  }

  const branchDeleted = options.deleteBranch ? await deleteRemoteHead(cwd, git, Number(options.number), ghBin) : false

  await quiet(git.raw(['fetch', 'origin', '--prune']))

  return { autoMerge: false, branchDeleted, merged: true }
}

async function shipDisableAutoMerge(repoPath: string, number: number, gitBin: null | string, ghBin: null | string) {
  const cwd = cwdFor(repoPath, 'Ship disable auto-merge')
  const git = gitFor(cwd, requireGit(gitBin))
  const args = ['pr', 'merge', String(Number(number)), ...(await pushRepoArgs(git)), '--disable-auto']
  const off = await runGh(args, cwd, ghBin)

  if (!off.ok) {
    throw new Error(`gh pr merge --disable-auto failed: ${tail(off.stderr) || 'is gh installed and authenticated?'}`)
  }

  return { ok: true }
}

async function shipMarkReady(repoPath: string, number: number, gitBin: null | string, ghBin: null | string) {
  const cwd = cwdFor(repoPath, 'Ship mark ready')
  const git = gitFor(cwd, requireGit(gitBin))
  const ready = await runGh(['pr', 'ready', String(Number(number)), ...(await pushRepoArgs(git))], cwd, ghBin)

  if (!ready.ok) {
    throw new Error(`gh pr ready failed: ${tail(ready.stderr) || 'is gh installed and authenticated?'}`)
  }

  return { ok: true }
}

async function shipPublish(
  repoPath: string,
  options: { name: string; private: boolean },
  gitBin: null | string,
  ghBin: null | string
) {
  const cwd = cwdFor(repoPath, 'Ship publish')
  const git = gitFor(cwd, requireGit(gitBin))
  const remotes = String((await quiet(git.raw(['remote']))) ?? '').split(/\s+/)

  if (remotes.includes('origin')) {
    throw new Error('This repo already has an origin remote')
  }

  const name = String(options?.name || '').trim()
  const visibility = options?.private === false ? '--public' : '--private'

  const created = await runGh(
    ['repo', 'create', name, visibility, '--source', '.', '--remote', 'origin', '--push'],
    cwd,
    ghBin
  )

  if (!created.ok) {
    throw new Error(`gh repo create failed: ${tail(created.stderr) || 'is gh installed and authenticated?'}`)
  }

  const printed = created.stdout
    .split('\n')
    .map(line => line.trim())
    .filter(line => line.startsWith('https://'))
    .pop()

  if (printed) {
    return { url: printed }
  }

  const view = await runGh(['repo', 'view', '--json', 'url', '-q', '.url'], cwd, ghBin)

  return { url: view.ok ? view.stdout.trim() : '' }
}

async function shipPrContext(repoPath: string, base: null | string | undefined, gitBin: null | string) {
  const empty = { commits: '', diff: '' }

  if (gitBin === null) {
    return empty
  }

  const cwd = await quiet(Promise.resolve().then(() => cwdFor(repoPath, 'Ship PR context')))
  const git = cwd ? (await quiet(readGitFor(cwd, gitBin)))?.git : null

  if (!git) {
    return empty
  }

  const given = base?.trim()
  // A renderer-supplied base is a ref, never an option.
  const ref = (given && !given.startsWith('-') ? given : null) || (await defaultRef(git, await defaultBranchName(git)))

  if (!ref) {
    return empty
  }

  const log = await quiet(git.raw(['log', '--no-show-signature', '--pretty=format:%s%n%n%b', `${ref}..HEAD`]))
  const diff = await quiet(git.diff([...NO_DRIVER_DIFF_FLAGS, `${ref}...HEAD`]))

  return {
    commits: capText(String(log ?? '').trim(), PR_CONTEXT_COMMITS_MAX_CHARS, 'commit log truncated'),
    diff: capText(String(diff ?? ''), PR_CONTEXT_DIFF_MAX_CHARS, 'diff truncated for PR drafting')
  }
}

export {
  githubRepoOf,
  shipCreateBranch,
  shipCreatePr,
  shipDisableAutoMerge,
  shipMarkReady,
  shipMergePr,
  shipPrContext,
  shipPublish,
  shipPull,
  shipStatus,
  shipUpdateBranch
}
