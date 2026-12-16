// IPC surface for git-driven features: worktree management ("Start work"),
// the composer coding rail's repo status, the Codex-style review pane, and
// repo-first project discovery. Extracted from main.ts; the git/gh binary
// resolvers stay injected because main.ts also uses them for self-update and
// plugin installs.
import { ipcMain } from 'electron'

import { registerForkSyncIpc } from './fork-sync'
import type * as GitRepoScan from './git-repo-scan'
import type * as GitReviewOps from './git-review-ops'
import type * as GitShipOps from './git-ship-ops'
import type * as GitWorktreeOps from './git-worktree-ops'
import { resolveRequestedPathForIpc } from './hardening'
import { registerSqliteTranscriptIpc } from './sqlite-transcript-ipc'
import { registerUsageSourcesIpc } from './usage-sources'

let gitReviewOpsPromise: Promise<typeof GitReviewOps> | undefined
let gitShipOpsPromise: Promise<typeof GitShipOps> | undefined
let gitWorktreeOpsPromise: Promise<typeof GitWorktreeOps> | undefined
let gitRepoScanPromise: Promise<typeof GitRepoScan> | undefined

const loadReviewOps = () =>
  (gitReviewOpsPromise ??= import('./git-review-ops').catch(err => {
    gitReviewOpsPromise = undefined
    throw err
  }))
const loadShipOps = () =>
  (gitShipOpsPromise ??= import('./git-ship-ops').catch(err => {
    gitShipOpsPromise = undefined
    throw err
  }))
const loadWorktreeOps = () =>
  (gitWorktreeOpsPromise ??= import('./git-worktree-ops').catch(err => {
    gitWorktreeOpsPromise = undefined
    throw err
  }))
const loadRepoScan = () =>
  (gitRepoScanPromise ??= import('./git-repo-scan').catch(err => {
    gitRepoScanPromise = undefined
    throw err
  }))

const loadGithubRepos = () => import('./github-repos')
const loadWorktreeSetupScript = () => import('./worktree-setup-script')

export interface GitIpcDeps {
  /** This machine's HERMES_HOME: a retained worktree is locked for its profile's chats. */
  hermesHome?: string
  resolveGitBinary: () => string | null
  resolveGhBinary: () => string | null
}

export function registerGitIpc({ hermesHome, resolveGitBinary, resolveGhBinary }: GitIpcDeps) {
  // Git-driven worktree management ("Start work" flow). Errors surface to the
  // renderer as rejected promises so it can toast a friendly message.
  ipcMain.handle('hermes:git:worktreeList', async (_event, repoPath) =>
    (await loadWorktreeOps()).listWorktrees(repoPath, resolveGitBinary())
  )

  ipcMain.handle('hermes:git:worktreeAdd', async (_event, repoPath, options) =>
    (await loadWorktreeOps()).addWorktree(repoPath, { ...(options || {}), hermesHome }, resolveGitBinary())
  )

  ipcMain.handle('hermes:git:worktreeRemove', async (_event, repoPath, worktreePath, options) =>
    (await loadWorktreeOps()).removeWorktree(repoPath, worktreePath, options || {}, resolveGitBinary())
  )

  ipcMain.handle('hermes:git:branchSwitch', async (_event, repoPath, branch) =>
    (await loadWorktreeOps()).switchBranch(repoPath, branch, resolveGitBinary())
  )

  ipcMain.handle('hermes:git:branchRename', async (_event, repoPath, from, to) =>
    (await loadWorktreeOps()).renameBranch(repoPath, from, to, resolveGitBinary())
  )

  ipcMain.handle('hermes:git:worktreeSetupScript', async (_event, repoPath) =>
    (await loadWorktreeSetupScript()).readSetupScript(resolveRequestedPathForIpc(repoPath, { purpose: 'Setup script' }))
  )

  ipcMain.handle('hermes:git:worktreeSetupStatus', async (_event, treePath) =>
    (await loadWorktreeSetupScript()).setupStatus(String(treePath || ''))
  )

  ipcMain.handle('hermes:git:worktreeRestore', async (_event, repoPath, worktreePath, branch, options) =>
    (await loadWorktreeOps()).restoreWorktree(
      repoPath,
      worktreePath,
      branch,
      { ...(options || {}), hermesHome },
      resolveGitBinary()
    )
  )

  ipcMain.handle('hermes:git:branchList', async (_event, repoPath) =>
    (await loadWorktreeOps()).listBranches(repoPath, resolveGitBinary())
  )

  ipcMain.handle('hermes:git:baseBranchList', async (_event, repoPath) =>
    (await loadWorktreeOps()).listBaseBranches(repoPath, resolveGitBinary())
  )

  // Compact repo status (branch, ahead/behind, change counts + files) for the
  // composer coding rail. Returns null on a non-repo / remote backend so the rail
  // hides cleanly rather than erroring.
  ipcMain.handle('hermes:git:repoStatus', async (_event, repoPath) =>
    (await loadReviewOps()).repoStatus(repoPath, resolveGitBinary())
  )

  // Codex-style review pane: list changed files for a scope, fetch one file's
  // unified diff, and stage / unstage / revert. Reads return empty on failure;
  // mutations reject so the renderer can toast.
  ipcMain.handle('hermes:git:review:list', async (_event, repoPath, scope, baseRef) =>
    (await loadReviewOps()).reviewList(repoPath, scope, baseRef, resolveGitBinary())
  )
  ipcMain.handle('hermes:git:review:diff', async (_event, repoPath, filePath, scope, baseRef, staged) =>
    (await loadReviewOps()).reviewDiff(repoPath, filePath, scope, baseRef, staged, resolveGitBinary())
  )
  // Working-tree-vs-HEAD diff for one file (the preview's "show the diff" view).
  ipcMain.handle('hermes:git:fileDiff', async (_event, repoPath, filePath) =>
    (await loadReviewOps()).fileDiffVsHead(repoPath, filePath, resolveGitBinary())
  )
  ipcMain.handle('hermes:git:review:stage', async (_event, repoPath, filePath) =>
    (await loadReviewOps()).reviewStage(repoPath, filePath ?? null, resolveGitBinary())
  )
  ipcMain.handle('hermes:git:review:unstage', async (_event, repoPath, filePath) =>
    (await loadReviewOps()).reviewUnstage(repoPath, filePath ?? null, resolveGitBinary())
  )
  ipcMain.handle('hermes:git:review:revert', async (_event, repoPath, filePath) =>
    (await loadReviewOps()).reviewRevert(repoPath, filePath ?? null, resolveGitBinary())
  )
  ipcMain.handle('hermes:git:review:revParse', async (_event, repoPath, ref) =>
    (await loadReviewOps()).reviewRevParse(repoPath, ref, resolveGitBinary())
  )
  ipcMain.handle('hermes:git:review:commit', async (_event, repoPath, message, push) =>
    (await loadReviewOps()).reviewCommit(repoPath, message, Boolean(push), resolveGitBinary())
  )
  ipcMain.handle('hermes:git:review:commitContext', async (_event, repoPath) =>
    (await loadReviewOps()).reviewCommitContext(repoPath, resolveGitBinary())
  )
  ipcMain.handle('hermes:git:review:push', async (_event, repoPath) =>
    (await loadReviewOps()).reviewPush(repoPath, resolveGitBinary())
  )
  ipcMain.handle('hermes:git:review:shipInfo', async (_event, repoPath) =>
    (await loadReviewOps()).reviewShipInfo(repoPath, resolveGhBinary(), resolveGitBinary())
  )
  ipcMain.handle('hermes:git:review:prList', async (_event, repoPath, branches, numbers) =>
    (await loadReviewOps()).reviewPrList(repoPath, resolveGhBinary(), branches, numbers, resolveGitBinary())
  )
  ipcMain.handle('hermes:git:review:createPr', async (_event, repoPath) =>
    (await loadReviewOps()).reviewCreatePr(repoPath, resolveGitBinary(), resolveGhBinary())
  )

  // The chat header's ship control: one status read for its next-step logic, and the mutations it
  // chains. Mutations reject with git's/gh's words so the renderer can toast them.
  ipcMain.handle('hermes:git:ship:status', async (_event, repoPath) =>
    (await loadShipOps()).shipStatus(repoPath, resolveGitBinary(), resolveGhBinary())
  )
  ipcMain.handle('hermes:git:ship:pull', async (_event, repoPath) =>
    (await loadShipOps()).shipPull(repoPath, resolveGitBinary())
  )
  ipcMain.handle('hermes:git:ship:createBranch', async (_event, repoPath, branch) =>
    (await loadShipOps()).shipCreateBranch(repoPath, String(branch || ''), resolveGitBinary())
  )
  ipcMain.handle('hermes:git:ship:createPr', async (_event, repoPath, options) =>
    (await loadShipOps()).shipCreatePr(repoPath, options || {}, resolveGitBinary(), resolveGhBinary())
  )
  ipcMain.handle('hermes:git:ship:mergePr', async (_event, repoPath, options) =>
    (await loadShipOps()).shipMergePr(repoPath, options || {}, resolveGitBinary(), resolveGhBinary())
  )
  ipcMain.handle('hermes:git:ship:disableAutoMerge', async (_event, repoPath, number) =>
    (await loadShipOps()).shipDisableAutoMerge(repoPath, Number(number), resolveGitBinary(), resolveGhBinary())
  )
  ipcMain.handle('hermes:git:ship:updateBranch', async (_event, repoPath, options) =>
    (await loadShipOps()).shipUpdateBranch(repoPath, options || {}, resolveGitBinary(), resolveGhBinary())
  )
  ipcMain.handle('hermes:git:ship:markReady', async (_event, repoPath, number) =>
    (await loadShipOps()).shipMarkReady(repoPath, Number(number), resolveGitBinary(), resolveGhBinary())
  )
  ipcMain.handle('hermes:git:ship:publish', async (_event, repoPath, options) =>
    (await loadShipOps()).shipPublish(repoPath, options || {}, resolveGitBinary(), resolveGhBinary())
  )
  ipcMain.handle('hermes:git:ship:prContext', async (_event, repoPath, base) =>
    (await loadShipOps()).shipPrContext(repoPath, base ?? null, resolveGitBinary())
  )

  // A new chat's project picker: the gh account's repos, and a clone into ~/code.
  ipcMain.handle('hermes:github:repos', async () => (await loadGithubRepos()).listGithubRepos(resolveGhBinary()))
  ipcMain.handle('hermes:github:clone', async (_event, nameWithOwner) =>
    (await loadGithubRepos()).cloneGithubRepo(String(nameWithOwner || ''), resolveGhBinary())
  )

  // Repo-first project discovery: scan bounded roots for git repos (pure fs walk,
  // no native addon). Never throws to the renderer — failures yield an empty list.
  ipcMain.handle('hermes:git:scanRepos', async (_event, roots, options) => {
    try {
      return await (await loadRepoScan()).scanGitRepos(roots || [], options || {})
    } catch {
      return []
    }
  })

  // Fork-only (FORK.md): status and dev-restart IPC for the upstream-sync rail row.
  registerForkSyncIpc({ resolveGitBinary })

  // Fork-only (FORK.md): other AI apps' usage limits for the Usage page (registered here, beside the
  // fork's other IPC, because main.ts may not grow).
  registerUsageSourcesIpc()

  // Direct read-only SQLite transcript fast path for local sessions (falls back
  // transparently to Python HTTP on lineage/compaction/media edge cases).
  registerSqliteTranscriptIpc({ resolveHermesHome: hermesHome ? () => hermesHome : undefined })
}
