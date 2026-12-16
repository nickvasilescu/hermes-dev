import type { SessionInfo } from '@/hermes'
import { sessionTitle } from '@/lib/chat-runtime'
import { desktopGitRoot } from '@/lib/desktop-fs'
import { requestOneShot } from '@/lib/oneshot'
import { loadTranscriptTurns, transcriptMarkdown, type TranscriptTurn } from '@/lib/session-transcript-text'
import { hermesTreeOf } from '@/lib/worktree-paths'
import { isLocalRow, restoreChatWorktree } from '@/store/chat-worktree-restore'
import { $freshDraftKey } from '@/store/composer'
import { dismissNotification, notify, notifyError } from '@/store/notifications'
import type { AgentProfileRoute } from '@/store/profile'
import { requestStartDraftSession, requestStartWorkSession } from '@/store/projects'

/**
 * Continue with ▸ <agent> (after T3's "Continue on another machine…"): the chat's agent writes a
 * short handoff brief, and a new chat with the chosen agent opens in the same folder with the brief
 * in its composer, for the user to edit before sending. The original chat is settled.
 *
 * The brief is a one-shot model call (`llm.oneshot`, lib/oneshot.ts): it never adds a turn to
 * either chat. A chat can't move between profiles (a branch stays with its own agent), so the
 * brief is what crosses over.
 */

const HANDOFF_INSTRUCTIONS = [
  'You write handoff briefs. Another AI agent will continue the conversation below without having seen it.',
  "Write a brief addressed to that agent: the user's goal, what has been done so far (decisions, files,",
  'commands, results), where things stand, open questions, and the next step. Keep exact names, paths,',
  'branches and identifiers. Use short markdown bullets or sections, under 250 words. Output only the brief.'
].join(' ')

/** Characters of transcript the brief is written from. */
export const HANDOFF_TRANSCRIPT_BUDGET = 48_000

/** How long the original waits for the new chat to come up before it stays as it is. */
const SETTLE_WINDOW_MS = 10_000

/** Pure: the transcript a brief is written from: the whole chat when it fits, else the opening ask
 *  and as much of the end as fits. */
export function handoffTranscript(turns: readonly TranscriptTurn[], budget = HANDOFF_TRANSCRIPT_BUDGET): string {
  const full = transcriptMarkdown(turns)

  if (full.length <= budget) {
    return full
  }

  const opening = transcriptMarkdown(turns.slice(0, 1)).slice(0, Math.floor(budget / 4))
  const gap = '\n\n[… earlier turns left out …]\n\n'

  return `${opening}${gap}${full.slice(-(budget - opening.length - gap.length))}`
}

/** Pure: a stand-in brief when none could be written: the ask and the latest reply. */
export function handoffFallback(turns: readonly TranscriptTurn[]): string {
  const ask = turns.find(turn => turn.role === 'user')
  const reply = turns.findLast(turn => turn.role === 'assistant')

  return [ask && `The ask:\n\n${ask.text}`, reply && reply !== ask && `Latest reply:\n\n${reply.text}`]
    .filter(Boolean)
    .join('\n\n')
}

/** Pure: what the new chat's composer holds. */
export function handoffDraft({ brief, fromAgent, title }: { brief: string; fromAgent: string; title: string }): string {
  return `Continuing a chat from ${fromAgent}: “${title}”.\n\n${brief.trim()}`
}

async function writeBrief(row: SessionInfo): Promise<null | string> {
  let turns: TranscriptTurn[]

  try {
    turns = await loadTranscriptTurns(row.id, row.profile)
  } catch (error) {
    notifyError(error, "Couldn't read this chat to hand it off")

    return null
  }

  try {
    const brief = await requestOneShot({
      input: handoffTranscript(turns),
      instructions: HANDOFF_INSTRUCTIONS,
      maxTokens: 1_200,
      // The configured side model, not a chat's: the chat may not be running, or may be another
      // profile's, whose runtime the ambient socket can't lend.
      sessionId: null,
      task: 'compression'
    })

    if (brief) {
      return brief
    }
  } catch (error) {
    notifyError(error, "Couldn't write a handoff brief, so the new chat starts from the chat's last reply")
  }

  return handoffFallback(turns)
}

/** Settle the original once the new chat is on screen, so the settle never advances the Inbox
 *  away from it (settling the chat in front opens the next card). */
function settleWhenReplaced(row: SessionInfo, settle: (row: SessionInfo) => void): void {
  const from = $freshDraftKey.get()
  let stop = () => {}
  const timer = window.setTimeout(() => stop(), SETTLE_WINDOW_MS)

  stop = $freshDraftKey.listen(next => {
    if (next !== from) {
      stop()
      window.clearTimeout(timer)
      settle(row)
    }
  })
}

/**
 * The folder a chat started from it works in: the chat's own. A Hermes worktree removed since is
 * put back on its branch first (chat-worktree-restore.ts, as reopening the chat does); one that
 * can't be is replaced by its repo, and the user is told. Empty: no folder (Home).
 */
export async function chatFolderFor(row: SessionInfo): Promise<string> {
  const cwd = row.cwd?.trim() || ''
  const tree = hermesTreeOf(cwd)

  // Other folders, and trees on another machine, are the user's to keep: used as they are.
  if (!tree || !isLocalRow(row)) {
    return cwd
  }

  const outcome = await restoreChatWorktree(row)

  if (outcome === 'present' || outcome === 'restored' || (await treeStillThere(tree.tree))) {
    return cwd
  }

  notify({ kind: 'info', message: `${tree.name} is gone, so the new chat works in ${tree.root}` })

  return tree.root
}

/** With no branch to put back (or a failed put-back) the tree may still be there. Git's root of a
 *  missing folder is the repo above it, so only the tree itself as its own root counts. */
async function treeStillThere(tree: string): Promise<boolean> {
  const root = await desktopGitRoot(tree).catch(() => null)
  const bare = (folder: string) => folder.replace(/[\\/]+$/, '')

  return Boolean(root) && bare(root ?? '') === bare(tree)
}

/** New chat on <branch>: a fresh chat with the same agent, in the chat's own worktree. */
export async function startChatInFolderOf(row: SessionInfo, owner: AgentProfileRoute): Promise<void> {
  const cwd = await chatFolderFor(row)

  if (cwd) {
    requestStartWorkSession(cwd, undefined, { owner })
  } else {
    requestStartDraftSession(null, owner)
  }
}

export interface ContinueWithAgentInput {
  /** The agent the chat belongs to, as the sidebar names it. */
  fromAgent: string
  row: SessionInfo
  settle: (row: SessionInfo) => void
  target: AgentProfileRoute
  /** The chosen agent, as the sidebar names it. */
  targetLabel: string
}

export async function continueWithAgent({
  fromAgent,
  row,
  settle,
  target,
  targetLabel
}: ContinueWithAgentInput): Promise<void> {
  const toast = notify({ kind: 'info', message: `Writing a handoff brief for ${targetLabel}…`, persistent: true })
  let brief: null | string
  let cwd = ''

  try {
    ;[brief, cwd] = await Promise.all([writeBrief(row), chatFolderFor(row)])
  } finally {
    dismissNotification(toast)
  }

  if (brief === null) {
    return
  }

  const draft = handoffDraft({ brief, fromAgent, title: sessionTitle(row) })

  settleWhenReplaced(row, settle)

  if (cwd) {
    requestStartWorkSession(cwd, draft, { owner: target })
  } else {
    requestStartDraftSession(null, target, draft)
  }
}
