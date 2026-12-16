// A repo's `.worktreesetup`: shell lines run in every new worktree Desktop makes (T3's
// `runOnWorktreeCreate` setup script), e.g. `pnpm install --frozen-lockfile`. It runs in the
// background unless a `# hermes: wait` line asks the first turn to wait for it. The renderer runs
// it only with the exact text the user approved for that repo (repo files are not trusted on
// their own), and the text is re-read here so an edit after approval never runs unasked.

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

import { execGit } from './no-console-git'

export const SETUP_FILE = '.worktreesetup'
const WAIT_RE = /^#\s*hermes:\s*wait\b/im
const WAIT_TIMEOUT_MS = 15 * 60_000

export interface WorktreeSetupScript {
  script: string
  wait: boolean
}

export interface WorktreeSetupStatus {
  code?: null | number
  log: string
  state: 'failed' | 'ok' | 'running'
}

/** The repo's setup script, or null when the file is absent or holds no command. */
export function readSetupScript(root: string): null | WorktreeSetupScript {
  let text: string

  try {
    text = fs.readFileSync(path.join(root, SETUP_FILE), 'utf8').replace(/^\uFEFF/, '')
  } catch {
    return null
  }

  const commands = text.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#'))

  return commands.length ? { script: text.trimEnd(), wait: WAIT_RE.test(text) } : null
}

const statusByTree = new Map<string, WorktreeSetupStatus>()

export function setupStatus(tree: string): null | WorktreeSetupStatus {
  return statusByTree.get(path.resolve(tree)) ?? null
}

/** The log sits in the tree's own git dir (`.git/worktrees/<name>/`), so it never dirties the tree. */
async function logPath(gitBin: string, tree: string): Promise<string> {
  const result = await execGit(gitBin, ['rev-parse', '--path-format=absolute', '--git-dir'], {
    cwd: tree,
    timeoutMs: 15_000
  }).catch(() => null)

  return path.join(result?.code === 0 ? result.stdout.trim() : tree, 'hermes-setup.log')
}

function shellFor(script: string): [string, string[]] {
  if (process.platform === 'win32') {
    const lines = script.split(/\r?\n/).filter(line => line.trim() && !line.trim().startsWith('#'))

    return ['cmd.exe', ['/d', '/s', '/c', lines.join(' && ')]]
  }

  return ['/bin/sh', ['-e', '-c', script]]
}

/**
 * Starts the approved script in `tree`. Null when the repo's script is gone or no longer matches
 * `approved`. With `wait`, resolves once it ends (killed after 15 minutes).
 */
export async function startSetupScript(
  gitBin: string,
  root: string,
  tree: string,
  approved: string
): Promise<null | WorktreeSetupStatus> {
  const current = readSetupScript(root)

  if (!current || current.script !== approved.trimEnd()) {
    return null
  }

  const key = path.resolve(tree)
  const log = await logPath(gitBin, tree)
  const out = fs.openSync(log, 'w')
  const [command, args] = shellFor(current.script)
  const status: WorktreeSetupStatus = { log, state: 'running' }

  statusByTree.set(key, status)

  const child = spawn(command, args, {
    cwd: tree,
    env: { ...process.env, HERMES_WORKTREE: tree, HERMES_WORKTREE_MAIN: root },
    stdio: ['ignore', out, out],
    windowsHide: true
  })

  const done = new Promise<WorktreeSetupStatus>(resolve => {
    const finish = (code: null | number) => {
      fs.closeSync(out)
      Object.assign(status, { code, state: code === 0 ? 'ok' : 'failed' })
      resolve(status)
    }

    child.once('error', () => finish(null))
    child.once('exit', code => finish(code))
  })

  if (!current.wait) {
    return status
  }

  const timer = setTimeout(() => child.kill(), WAIT_TIMEOUT_MS)

  return done.finally(() => clearTimeout(timer))
}
