import { atom } from 'nanostores'

import { getApiRequestConnection } from '@/api/client'
import type { HermesGitWorktree, HermesRepoStatus } from '@/global'
import { desktopGit, desktopGitFor, type GitOwnerRoute } from '@/lib/desktop-git'
import { insideLinkedWorktree } from '@/lib/worktree-paths'

import { repoStatusForCwd } from './coding-status'
import { setNewestPendingNewChatPhase } from './pending-new-chats'
import { startWorkInRepo } from './projects'
import type { SessionOwnerRoute } from './session-request-router'
import { worktreeDefaultFor, worktreeDefaultScope } from './worktree-default'

/**
 * Where a new chat works, after T3 Code's "Local / New worktree" choice: in the folder itself, or
 * in a fresh git worktree with its own branch so chats running at the same time never edit the
 * same checkout. The profile's `worktree` config key sets the default for every git folder (T3's
 * environment default, worktree-default.ts); a folder's own pick overrides it (T3's project
 * default), so starting three parallel tasks is three sends. The worktree is made when the chat is
 * created, before its first turn, so the agent never starts in the shared checkout.
 */
type CheckoutMode = 'local' | 'worktree'
export type NewChatWorkspaceMode = CheckoutMode | 'cloud'

const STORAGE_KEY = 'hermes.desktop.newChatWorkspaceMode'

export const folderKey = (folder: string) => folder.trim().replace(/[\\/]+$/, '')

function loadModes(): Record<string, CheckoutMode> {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}')

    if (!parsed || typeof parsed !== 'object') {
      return {}
    }

    return Object.fromEntries(
      Object.entries(parsed as Record<string, unknown>).filter(([, mode]) => mode === 'worktree' || mode === 'local')
    ) as Record<string, CheckoutMode>
  } catch {
    return {}
  }
}

/** Folders whose own pick differs from the default (absent = follow the default). */
export const $workspaceModeByFolder = atom<Record<string, CheckoutMode>>(loadModes())

export function workspaceModeFor(folder: null | string | undefined, fallback: CheckoutMode = 'local'): CheckoutMode {
  return folder ? ($workspaceModeByFolder.get()[folderKey(folder)] ?? fallback) : 'local'
}

/** Remembers a folder's pick. A pick equal to the folder's default is stored as no pick, so the
 *  folder follows the default again when it changes. */
export function setWorkspaceModeFor(folder: string, mode: CheckoutMode, fallback: CheckoutMode = 'local'): void {
  const key = folderKey(folder)

  if (!key) {
    return
  }

  const next = { ...$workspaceModeByFolder.get() }

  if (mode === fallback) {
    delete next[key]
  } else {
    next[key] = mode
  }

  $workspaceModeByFolder.set(next)

  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Storage full or blocked: the choice still holds for this window.
  }
}

/** The branch the next worktree of a folder starts from, when picked (else the trunk from origin). */
export const $worktreeBaseByFolder = atom<Record<string, string>>({})

export function setWorktreeBase(folder: string, base: null | string): void {
  const next = { ...$worktreeBaseByFolder.get() }
  const key = folderKey(folder)

  if (base) {
    next[key] = base
  } else {
    delete next[key]
  }

  $worktreeBaseByFolder.set(next)
}

/**
 * Where a new worktree starts with no pick (after T3): the trunk as origin has it now, fetched at
 * creation. Starting from whatever the main checkout has checked out carried that branch's unmerged
 * (or since squash-merged) commits into every new chat, and each of its PRs then conflicted. A repo
 * without an origin copy of the trunk falls back to the local trunk when the tree is made.
 */
export function defaultWorktreeBase(status: Pick<HermesRepoStatus, 'branch' | 'defaultBranch'> | null | undefined) {
  return status?.defaultBranch ? `origin/${status.defaultBranch}` : (status?.branch ?? null)
}

/** The base branch a new worktree of `folder` would start from, or null for git's HEAD. */
export function worktreeBaseFor(folder: string): null | string {
  return $worktreeBaseByFolder.get()[folderKey(folder)] || defaultWorktreeBase(repoStatusForCwd(folder).get())
}

const randomHex = (bytes: number) =>
  Array.from(globalThis.crypto.getRandomValues(new Uint8Array(bytes)), byte => byte.toString(16).padStart(2, '0')).join(
    ''
  )

/** What a folder's new chats do with no pick of their own: a new worktree when the profile says
 *  so, except in a folder that already is a worktree, where the chat works in that tree (T3's
 *  "New thread in this worktree"). */
export function defaultModeForFolder(
  folder: string,
  alwaysWorktree: boolean,
  worktrees: readonly HermesGitWorktree[]
): CheckoutMode {
  return alwaysWorktree && !insideLinkedWorktree(folder, worktrees) ? 'worktree' : 'local'
}

/** A tree and branch no other chat has: `.worktrees/hermes-<hex>` on `hermes/<hex>`. The
 *  `hermes-` folder prefix puts it on the sweep's base tier once no chat with history uses it. */
export function newWorktreeNames(hex = randomHex(4)): { branch: string; name: string } {
  return { branch: `hermes/${hex}`, name: `hermes-${hex}` }
}

/** The gateway whose git makes the tree: none for the window's own connection. */
export function gitOwnerForRoute(route: null | SessionOwnerRoute | undefined): GitOwnerRoute | undefined {
  if (!route || route.connectionId === (getApiRequestConnection() ?? 'local')) {
    return undefined
  }

  return { connectionId: route.connectionId, profile: route.targetProfile ?? route.profile }
}

/**
 * The worktree list of `folder`'s repo, or null when it isn't a git repo the route's git can see.
 * Asked fresh at send time: a folder that only follows the default is never assumed to be a repo.
 */
async function repoWorktrees(folder: string, owner: GitOwnerRoute | undefined): Promise<HermesGitWorktree[] | null> {
  const git = owner ? desktopGitFor(owner) : desktopGit()

  if (!git) {
    return null
  }

  try {
    return (await git.repoStatus(folder)) ? await git.worktreeList(folder) : null
  } catch {
    return null
  }
}

/** Should this send make a worktree? A forced one (a comparison) does in any git repo; otherwise a
 *  folder's own pick decides and, with none, the profile's `worktree` default does, for git repos
 *  that aren't already a worktree. */
async function wantsWorktree(
  folder: string,
  route: null | SessionOwnerRoute | undefined,
  profile: string,
  forced: boolean
): Promise<boolean> {
  if (forced) {
    return (await repoWorktrees(folder, gitOwnerForRoute(route))) !== null
  }

  const picked = $workspaceModeByFolder.get()[folder]

  if (picked) {
    return picked === 'worktree'
  }

  if (!(await worktreeDefaultFor(worktreeDefaultScope(route, profile)))) {
    return false
  }

  const worktrees = await repoWorktrees(folder, gitOwnerForRoute(route))

  return worktrees !== null && defaultModeForFolder(folder, true, worktrees) === 'worktree'
}

/**
 * The folder a new chat is created in: `cwd` itself, or, when the folder is set to (or defaults
 * to) New worktree, a fresh worktree of it (locked for this profile's chats, `.worktreeinclude`
 * files copied). Throws when the worktree can't be made, so the send stops instead of running in
 * the shared checkout. `forced` (one chat of a comparison) makes the worktree whatever the folder's
 * mode, from the base the whole comparison captured, and leaves a non-git folder as it is.
 */
export async function provisionNewChatWorktree(
  cwd: string,
  route: null | SessionOwnerRoute | undefined,
  profile: string,
  forced?: { base: null | string }
): Promise<string> {
  const folder = folderKey(cwd)

  if (!folder || !(await wantsWorktree(folder, route, profile, Boolean(forced)))) {
    return cwd
  }

  // The send's Inbox card says what it is waiting on (pending-new-chats.ts).
  setNewestPendingNewChatPhase('worktree')
  const { branch, name } = newWorktreeNames()
  const base = (forced ? forced.base : worktreeBaseFor(folder)) ?? undefined
  const lockProfile = route?.targetProfile ?? route?.profile ?? profile
  const owner = gitOwnerForRoute(route)
  // The repo's `.worktreesetup`, once the user has approved its exact text (local git only).
  // Loaded lazily: its confirm/notification imports are heavy for this widely imported module.
  const setupFlow = owner ? null : await import('./worktree-setup')
  const setup = await setupFlow?.approvedSetupScript(folder)

  let result: Awaited<ReturnType<typeof startWorkInRepo>>

  try {
    result = await startWorkInRepo(folder, { base, branch, name, profile: lockProfile, retain: true, setup }, owner)
  } catch (err) {
    throw new Error(`Couldn't create a worktree: ${err instanceof Error ? err.message : String(err)}`)
  }

  if (!result) {
    throw new Error("Couldn't create a worktree: git isn't available for this folder")
  }

  setWorktreeBase(folder, null)
  setNewestPendingNewChatPhase('starting')

  // A readable branch name once the chat has its title (loaded lazily: it watches the session list).
  const made = result

  if (setup) {
    void setupFlow?.reportSetup(made.path)
  }

  if (!owner) {
    void import('./worktree-branch-names').then(names =>
      names.renameWorktreeBranchOnTitle(made.path, folder, made.branch)
    )
  }

  return result.path
}
