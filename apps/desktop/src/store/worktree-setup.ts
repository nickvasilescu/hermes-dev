import { desktopGit } from '@/lib/desktop-git'

import { confirm } from './confirm'
import { folderKey } from './new-chat-worktree'
import { notify } from './notifications'

/**
 * The approval side of a repo's `.worktreesetup` (electron/worktree-setup-script.ts). A cloned repo
 * must not run commands on this machine just because a worktree was made, so the exact script text
 * is approved once per repo, and asked again whenever it changes (T3 approves its worktree
 * commands the same way). Approvals live in this window's storage, per repo folder.
 */
const STORAGE_KEY = 'hermes.desktop.worktreeSetupApprovals'
const POLL_MS = 3_000
const POLL_LIMIT_MS = 30 * 60_000

function approvals(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(globalThis.localStorage?.getItem(STORAGE_KEY) ?? '{}')

    return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {}
  } catch {
    return {}
  }
}

function approve(repo: string, script: string): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, JSON.stringify({ ...approvals(), [folderKey(repo)]: script }))
  } catch {
    // Storage blocked: the next worktree asks again.
  }
}

/** The repo's setup script when it may run in the next worktree: already approved as-is, or
 *  approved now. Undefined when there is none, the user skips it, or git is a remote backend's. */
export async function approvedSetupScript(repo: string): Promise<string | undefined> {
  const info = await desktopGit()
    ?.worktreeSetupScript?.(repo)
    .catch(() => null)

  if (!info) {
    return undefined
  }

  if (approvals()[folderKey(repo)] === info.script) {
    return info.script
  }

  const ok = await confirm({
    cancelLabel: 'Skip this time',
    confirmLabel: 'Run setup',
    description: `This project's .worktreesetup runs in each new worktree${info.wait ? ' before the chat starts' : ', in the background'}:\n\n${info.script}\n\nYou'll be asked again if it changes.`,
    title: 'Run worktree setup?'
  })

  if (!ok) {
    return undefined
  }

  approve(repo, info.script)

  return info.script
}

/** Tells the user how a background setup in `tree` went; a waited one has already ended. */
export async function reportSetup(tree: string): Promise<void> {
  const git = desktopGit()
  const started = Date.now()
  let announced = false

  while (git?.worktreeSetupStatus && Date.now() - started < POLL_LIMIT_MS) {
    const status = await git.worktreeSetupStatus(tree).catch(() => null)

    if (!status) {
      return
    }

    if (status.state === 'ok') {
      if (announced) {
        notify({ durationMs: 4_000, kind: 'success', message: 'Worktree setup finished.' })
      }

      return
    }

    if (status.state === 'failed') {
      notify({ kind: 'error', message: `Worktree setup failed (exit ${status.code ?? '?'}). Log: ${status.log}` })

      return
    }

    if (!announced) {
      announced = true
      notify({ durationMs: 4_000, kind: 'info', message: 'Running worktree setup in the background…' })
    }

    await new Promise(resolve => setTimeout(resolve, POLL_MS))
  }
}
