import type { HermesGitWorktree } from '@/global'

/** Pure path questions about a repo's worktrees (no store, no git): shared by new-chat
 *  provisioning, the shared-checkout guard and the composer's branch menu. */
const slashed = (path: string) => path.trim().replace(/\\/g, '/').replace(/\/+$/, '')

/** Is `folder` (or a folder under it) one of the repo's linked worktrees, not its main checkout? */
export function insideLinkedWorktree(folder: string, worktrees: readonly HermesGitWorktree[]): boolean {
  const target = slashed(folder)

  return worktrees.some(tree => {
    const root = slashed(tree.path)

    return !tree.isMain && Boolean(root) && (target === root || target.startsWith(`${root}/`))
  })
}

/** Is `folder` the checkout at `checkout` or a folder under it? */
export function insideFolder(folder: string, checkout: string): boolean {
  const target = slashed(folder)
  const root = slashed(checkout)

  return Boolean(root) && (target === root || target.startsWith(`${root}/`))
}

/** A tree a New-worktree chat made (new-chat-worktree.ts), `<repo>/.worktrees/hermes-<hex>`. */
export interface HermesTree {
  name: string
  root: string
  tree: string
}

const HERMES_TREE_RE = /^((.+?)[\\/]\.worktrees[\\/](hermes-[0-9a-f]{8}))(?:[\\/].*)?$/

/** The Hermes-made tree `cwd` is (or is under), or null for any other folder. */
export function hermesTreeOf(cwd: null | string | undefined): HermesTree | null {
  const match = cwd?.trim().match(HERMES_TREE_RE)

  return match ? { name: match[3], root: match[2], tree: match[1] } : null
}
