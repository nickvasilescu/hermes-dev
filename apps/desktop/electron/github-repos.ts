// "Clone from GitHub" for a new chat's project picker: list the signed-in gh account's repos and
// clone one into ~/code/<repo>. Both go through the user's own `gh` (its keyring auth), never a
// token of ours.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export interface GithubRepoSummary {
  description: string
  isPrivate: boolean
  nameWithOwner: string
  updatedAt: string
}

const REPO_NAME = /^[\w.-]+\/[\w.-]+$/

function ghEnv(ghBin: null | string): NodeJS.ProcessEnv {
  const extra = [ghBin ? path.dirname(ghBin) : '', '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].filter(
    dir => dir && dir !== '.'
  )

  return { ...process.env, PATH: [...extra, process.env.PATH].filter(Boolean).join(path.delimiter) }
}

function runGh(args: string[], ghBin: null | string, timeout: number): Promise<{ stdout: string }> {
  return new Promise((resolve, reject) => {
    execFile(
      ghBin || 'gh',
      args,
      { env: ghEnv(ghBin), maxBuffer: 16 * 1024 * 1024, timeout, windowsHide: true },
      (err, stdout, stderr) => {
        if (err) {
          const detail = String(stderr || '').trim() || err.message
          reject(new Error(detail.split('\n').slice(-3).join(' ')))
        } else {
          resolve({ stdout: String(stdout || '') })
        }
      }
    )
  })
}

/** The account's repos, most recently pushed first (gh's own order). */
export async function listGithubRepos(ghBin: null | string): Promise<GithubRepoSummary[]> {
  const { stdout } = await runGh(
    ['repo', 'list', '--limit', '200', '--json', 'nameWithOwner,description,isPrivate,updatedAt'],
    ghBin,
    30_000
  )
  const rows = JSON.parse(stdout || '[]') as Partial<GithubRepoSummary>[]

  return rows
    .filter(row => typeof row.nameWithOwner === 'string' && REPO_NAME.test(row.nameWithOwner))
    .map(row => ({
      description: row.description ?? '',
      isPrivate: Boolean(row.isPrivate),
      nameWithOwner: row.nameWithOwner as string,
      updatedAt: row.updatedAt ?? ''
    }))
}

/** Clones `owner/name` into ~/code/<name> (a partial clone, so big repos land fast) and answers the
 *  folder. A folder that is already there is reused as it is, never overwritten. */
export async function cloneGithubRepo(nameWithOwner: string, ghBin: null | string): Promise<string> {
  if (!REPO_NAME.test(nameWithOwner)) {
    throw new Error(`Not a GitHub repo name: ${nameWithOwner}`)
  }

  const root = path.join(os.homedir(), 'code')
  const dest = path.join(root, nameWithOwner.split('/')[1])

  if (fs.existsSync(dest)) {
    return dest
  }

  fs.mkdirSync(root, { recursive: true })
  await runGh(['repo', 'clone', nameWithOwner, dest, '--', '--filter=blob:none'], ghBin, 10 * 60_000)

  return dest
}
