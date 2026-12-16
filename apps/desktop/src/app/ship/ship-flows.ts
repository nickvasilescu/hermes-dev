import { requestComposerFocus, requestComposerInsertAcked } from '@/app/chat/composer/focus'
import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import type { HermesMergeMethod, HermesShipPr, HermesShipUpdateResult } from '@/global'
import { desktopGit } from '@/lib/desktop-git'
import { requestOneShot } from '@/lib/oneshot'
import type { ShipStep } from '@/lib/ship-action'
import { SHIP_COPY as C } from '@/lib/ship-copy'
import { buildFixChecksPrompt, buildResolveConflictsPrompt } from '@/lib/ship-handoff'
import { cleanUpChatWorktree } from '@/store/chat-worktree-cleanup'
import { refreshRepoStatus } from '@/store/coding-status'
import { dismissNotification, notify, notifyError } from '@/store/notifications'
import { refreshPullRequests, stampSessionPrBranch } from '@/store/pull-requests'
import { $reviewOpen, refreshReview, refreshShipInfo, reviewRepoCwd } from '@/store/review'
import { $sessions } from '@/store/session'
import { linkShipPr } from '@/store/session-pr-links'
import { settleSessions } from '@/store/session-triage'
import { refreshShipStatus, setShipBusy, setShipSuccess, shipStatusFor } from '@/store/ship'

// What the ship control's buttons and dialogs do: each flow marks the folder busy, shows one
// progress toast it keeps replacing (T3's stacked toast), then refreshes everything that reads git
// (the control, the composer's coding row, the review pane, PR badges). A failure toasts git's or
// gh's own words and leaves the folder as it was after the last step that worked.

export interface ShipContext {
  cwd: string
  sessionId: null | string
}

export interface ShipRunOptions {
  message?: string
  prTitle?: string
  prBody?: string
  draft?: boolean
}

const toastId = (cwd: string) => `ship:${cwd}`

function progress(cwd: string, step: string): void {
  setShipBusy(cwd, step)
  notify({ durationMs: 0, id: toastId(cwd), kind: 'info', message: step, persistent: true, title: C.control })
}

function bridges() {
  const git = desktopGit()

  if (!git?.ship) {
    throw new Error(C.hintUnavailable)
  }

  return { review: git.review, ship: git.ship }
}

const sessionRow = (sessionId: null | string) => (sessionId ? $sessions.get().find(s => s.id === sessionId) : undefined)

async function afterShip(cwd: string): Promise<void> {
  await refreshShipStatus(cwd, true)
  void refreshRepoStatus(cwd)

  if ($reviewOpen.get() && reviewRepoCwd() === cwd) {
    void refreshReview()
    void refreshShipInfo()
  }
}

/** Run a flow with the busy flag + progress toast, and always refresh afterwards. */
async function withShip<T>(cwd: string, work: () => Promise<T>): Promise<T | undefined> {
  try {
    return await work()
  } catch (err) {
    dismissNotification(toastId(cwd))
    notifyError(err, C.failed, { id: toastId(cwd) })

    return undefined
  } finally {
    setShipBusy(cwd, null)
    void afterShip(cwd)
  }
}

function done(
  cwd: string,
  message: string,
  action?: { label: string; onClick: () => void },
  inlineLabel?: string
): void {
  setShipSuccess(cwd, inlineLabel ?? message)
  notify({ action, durationMs: 6_000, id: toastId(cwd), kind: 'success', message, title: C.control })
}

// ── Drafting (one-shot model calls outside the conversation; never break its cache) ──────────

export async function draftCommitMessage(cwd: string, sessionId: null | string): Promise<string> {
  const context = await desktopGit()?.review?.commitContext?.(cwd)

  if (!context?.diff.trim()) {
    return ''
  }

  return requestOneShot({
    sessionId,
    template: 'commit_message',
    temperature: 0.4,
    variables: { avoid: '', diff: context.diff, recent_commits: context.recent }
  }).catch(() => '')
}

const PR_INSTRUCTIONS = [
  'You write GitHub pull request descriptions from a branch diff.',
  'Reply with the PR title on the first line (imperative mood, under 72 characters, no prefix like "Title:"),',
  'then a blank line, then a concise Markdown body: a short summary paragraph, then a "## Changes" bullet list.',
  'Describe only what the diff shows. No preamble, no closing remarks.'
].join(' ')

/** First non-empty line is the title; the rest is the body. */
export function parsePrDraft(text: string): { body: string; title: string } {
  const lines = text.replace(/\r/g, '').split('\n')
  const first = lines.findIndex(line => line.trim())

  if (first < 0) {
    return { body: '', title: '' }
  }

  const title = lines[first]
    .replace(/^#+\s*/, '')
    .replace(/^title:\s*/i, '')
    .replace(/^["'`]|["'`]$/g, '')
    .trim()

  return {
    body: lines
      .slice(first + 1)
      .join('\n')
      .trim(),
    title
  }
}

export async function draftPr(
  cwd: string,
  sessionId: null | string,
  base?: string
): Promise<{ body: string; title: string }> {
  const context = await desktopGit()?.ship?.prContext(cwd, base ?? null)

  if (!context?.commits.trim() && !context?.diff.trim()) {
    return { body: '', title: '' }
  }

  const text = await requestOneShot({
    input: `Commits:\n${context.commits}\n\nDiff:\n${context.diff}`,
    instructions: PR_INSTRUCTIONS,
    maxTokens: 900,
    sessionId,
    temperature: 0.3
  }).catch(() => '')

  return parsePrDraft(text)
}

/** `hermes/<slug of the chat title>`, or a short random one. */
export function suggestBranchName(title?: null | string): string {
  const slug = (title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/, '')

  return `hermes/${slug || Math.random().toString(16).slice(2, 10)}`
}

// ── Flows ────────────────────────────────────────────────────────────────────

async function commitStep(ctx: ShipContext, message?: string): Promise<void> {
  const { review } = bridges()
  let text = message?.trim() ?? ''

  if (!text) {
    progress(ctx.cwd, C.stepDrafting)
    text = (await draftCommitMessage(ctx.cwd, ctx.sessionId)).trim()
  }

  const changed = shipStatusFor(ctx.cwd).get()?.changed ?? 0

  progress(ctx.cwd, C.stepCommitting)
  await retryOnIndexLock(() =>
    review.commit(ctx.cwd, text || `Update ${changed} file${changed === 1 ? '' : 's'}`, false)
  )
}

async function prStep(ctx: ShipContext, options: ShipRunOptions): Promise<{ number: number; url: string }> {
  const { ship } = bridges()
  let title = options.prTitle?.trim() ?? ''
  let body = options.prBody ?? ''

  if (!title) {
    progress(ctx.cwd, C.stepDraftingPr)
    const drafted = await draftPr(ctx.cwd, ctx.sessionId)
    title = drafted.title
    body = drafted.body
  }

  progress(ctx.cwd, C.stepOpeningPr)
  const created = await ship.createPr(ctx.cwd, { body, draft: options.draft, title })
  const branch = shipStatusFor(ctx.cwd).get()?.branch
  const row = sessionRow(ctx.sessionId)

  if (row?.git_repo_root && branch) {
    stampSessionPrBranch(row.id, row.git_repo_root, branch)
    void refreshPullRequests({ [row.git_repo_root]: [branch] }, true)
  }

  // The backend links it to the chat: auto-settle on merge, and the PR card's watch.
  void linkShipPr(row, created)

  return created
}

const LOCK_RETRIES = 3
const LOCK_RETRY_MS = 400

/** A background `git status` (the composer's coding row, an agent's own git) can hold index.lock
 *  for a moment; a commit or branch switch that meets it waits briefly instead of failing. */
export async function retryOnIndexLock<T>(work: () => Promise<T>, attempts = LOCK_RETRIES): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await work()
    } catch (err) {
      if (attempt >= attempts || !/index\.lock/.test(String((err as Error)?.message ?? err))) {
        throw err
      }

      await new Promise(resolve => setTimeout(resolve, LOCK_RETRY_MS * attempt))
    }
  }
}

const openUrl = (url: string) => () => void window.hermesDesktop?.openExternal?.(url)

/** Commit → push → PR, as far as `steps` says (the header's primary button and the dialogs). */
export function runShipSteps(ctx: ShipContext, steps: readonly ShipStep[], options: ShipRunOptions = {}) {
  return withShip(ctx.cwd, async () => {
    const results: string[] = []
    let pr: { number: number; url: string } | null = null

    if (steps.includes('commit')) {
      await commitStep(ctx, options.message)
      results.push(C.committed)
    }

    if (steps.includes('push') && !steps.includes('pr')) {
      progress(ctx.cwd, C.stepPushing)
      await bridges().review.push(ctx.cwd)
      results.push(C.pushed)
    }

    if (steps.includes('pr')) {
      // createPr pushes (setting upstream) itself.
      progress(ctx.cwd, C.stepPushing)
      pr = await prStep(ctx, options)
      results.push(C.pushed, C.prOpened(pr.number))
    }

    done(
      ctx.cwd,
      results.join(' · '),
      pr?.url ? { label: C.openPr, onClick: openUrl(pr.url) } : undefined,
      pr ? C.prOpened(pr.number) : results.at(-1)
    )
  })
}

export function shipPull(ctx: ShipContext) {
  return withShip(ctx.cwd, async () => {
    progress(ctx.cwd, C.stepPulling)
    await bridges().ship.pull(ctx.cwd)
    done(ctx.cwd, C.pulled)
  })
}

export function shipCreateBranch(ctx: ShipContext, name: string) {
  return withShip(ctx.cwd, async () => {
    const { branch } = await retryOnIndexLock(() => bridges().ship.createBranch(ctx.cwd, name))
    done(ctx.cwd, C.branchCreated(branch))

    return branch
  })
}

export function shipMarkReady(ctx: ShipContext, number: number) {
  return withShip(ctx.cwd, async () => {
    await bridges().ship.markReady(ctx.cwd, number)
    done(ctx.cwd, C.readyForReview(number))
  })
}

export function shipPublish(ctx: ShipContext, options: { name: string; private: boolean }) {
  return withShip(ctx.cwd, async () => {
    progress(ctx.cwd, C.stepPublishing)
    const { url } = await bridges().ship.publish(ctx.cwd, options)
    done(ctx.cwd, C.published, url ? { label: 'Open', onClick: openUrl(url) } : undefined)
  })
}

/** Settle the chat (inbox zero) and remove its New-worktree checkout when nothing else needs it. */
export async function shipCleanUp(ctx: ShipContext): Promise<void> {
  const row = sessionRow(ctx.sessionId)

  if (!row) {
    return
  }

  settleSessions([sessionRowKey(row)])
  await cleanUpChatWorktree(row, null, $sessions.get())
}

export function shipMerge(
  ctx: ShipContext,
  pr: Pick<HermesShipPr, 'headBranch' | 'number'>,
  options: { method: HermesMergeMethod; deleteBranch: boolean; cleanUp: boolean; auto?: boolean }
) {
  return withShip(ctx.cwd, async () => {
    progress(ctx.cwd, C.stepMerging)
    const result = await bridges().ship.mergePr(ctx.cwd, {
      auto: options.auto,
      deleteBranch: options.deleteBranch,
      method: options.method,
      number: pr.number
    })

    if (result.autoMerge) {
      done(ctx.cwd, C.autoMergeOn(pr.number))

      return
    }

    const row = sessionRow(ctx.sessionId)

    if (row?.git_repo_root && pr.headBranch) {
      void refreshPullRequests({ [row.git_repo_root]: [pr.headBranch] }, true)
    }

    done(
      ctx.cwd,
      [C.merged(pr.number), result.branchDeleted ? C.branchDeleted(pr.headBranch) : ''].filter(Boolean).join(' '),
      undefined,
      C.merged(pr.number)
    )

    if (options.cleanUp) {
      await shipCleanUp(ctx)
    }
  })
}

export function shipDisableAutoMerge(ctx: ShipContext, number: number) {
  return withShip(ctx.cwd, async () => {
    await bridges().ship.disableAutoMerge(ctx.cwd, number)
    done(ctx.cwd, C.autoMergeOff(number))
  })
}

// ── Hand-offs to the agent (T3's "Resolve" and "Fix") ─────────────────────────

/** Put a task in the focused chat's composer for the user to read and send; never sends it. When
 *  no composer takes it (another surface holds focus), copy it so it isn't lost. */
export async function handTaskToChat(prompt: string): Promise<'composer' | 'clipboard'> {
  if (await requestComposerInsertAcked(prompt, { target: 'active' })) {
    requestComposerFocus('active')

    return 'composer'
  }

  await navigator.clipboard?.writeText(prompt)

  return 'clipboard'
}

async function handOff(ctx: ShipContext, prompt: string, message?: string): Promise<void> {
  const where = await handTaskToChat(prompt)

  notify({
    durationMs: 8_000,
    id: toastId(ctx.cwd),
    kind: 'info',
    message: where === 'composer' ? (message ?? C.taskInComposer) : C.taskCopied,
    title: C.control
  })
}

type HandoffPr = Pick<HermesShipPr, 'baseBranch' | 'checks' | 'headBranch' | 'number' | 'url'>

export function shipResolveConflicts(ctx: ShipContext, pr: HandoffPr, conflicts: readonly string[] = []) {
  return handOff(ctx, buildResolveConflictsPrompt(pr, conflicts))
}

export function shipFixChecks(ctx: ShipContext, pr: HandoffPr) {
  return handOff(ctx, buildFixChecksPrompt(pr))
}

/** The toast line for a finished update: what moved, what a squash restack dropped, the push. */
export function describeUpdate(result: HermesShipUpdateResult): string {
  if (result.status === 'up-to-date') {
    return C.alreadyUpToDate(result.base)
  }

  return [
    C.updated(result.base, result.replayed),
    result.restackedFrom ? C.restacked(result.dropped, result.restackedFrom) : '',
    result.pushed ? C.forcePushed : ''
  ]
    .filter(Boolean)
    .join(' · ')
}

/** "Update branch": rebase onto the latest base (restacking after a squash merge) and force-push
 *  with lease. Conflicts leave the checkout as it was and go to the agent as a task. */
export function shipUpdateBranch(ctx: ShipContext, target: { base: string; branch: string; pr: HandoffPr | null }) {
  return withShip(ctx.cwd, async () => {
    progress(ctx.cwd, C.stepUpdating(target.base))
    const result = await bridges().ship.updateBranch(ctx.cwd, { base: target.base })

    if (result.status !== 'conflicts') {
      done(ctx.cwd, describeUpdate(result))

      return
    }

    const ref = target.pr ?? { baseBranch: target.base, headBranch: target.branch }

    dismissNotification(toastId(ctx.cwd))
    await handOff(ctx, buildResolveConflictsPrompt(ref, result.conflicts), C.updateConflicts(result.conflicts.length))
  })
}
