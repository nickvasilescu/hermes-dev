import type { LinkedPr, SessionPrLinkResult } from '@hermes/shared'

import { sessionOwnerKey } from '@/app/chat/sidebar/simplified-session-identity'
import { setSessions } from '@/store/session'
import { requestForOwnedSession } from '@/store/session-states'
import type { SessionInfo } from '@/types/hermes'

/**
 * Pull requests linked to a chat (`SessionInfo.linked_prs`, backend-owned) and the gateway PR
 * watch on them, through `session.pr_link`. The ship control links the PR it just opened; the PR
 * card's eye turns the watch on and off. A backend without the method refuses, and the row keeps
 * no `linked_prs` field, so the eye never shows there.
 */

export interface PrRef {
  repo: string
  number: number
}

type PrLinkAction = 'link' | 'unlink' | 'unwatch' | 'watch'

export type PrLinkRequest = (sessionId: string, params: Record<string, unknown>) => Promise<SessionPrLinkResult>

const PR_URL = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#].*)?$/

const rejectUnowned = async <T>(): Promise<T> => {
  throw new Error('Session owner unavailable')
}

const defaultRequest: PrLinkRequest = (sessionId, params) =>
  requestForOwnedSession<SessionPrLinkResult>(sessionId, rejectUnowned, 'session.pr_link', params)

let request: PrLinkRequest = defaultRequest

export function parsePrUrl(url: string | undefined): null | PrRef {
  const match = PR_URL.exec(url?.trim() ?? '')

  return match ? { number: Number(match[2]), repo: match[1] } : null
}

/** Whether the row's backend tracks links at all (older backends send no `linked_prs`). */
export const rowTracksPrLinks = (row: SessionInfo | undefined): row is SessionInfo & { linked_prs: LinkedPr[] } =>
  Array.isArray(row?.linked_prs)

export function prLinkFor(row: SessionInfo | undefined, ref: PrRef): LinkedPr | undefined {
  const repo = ref.repo.toLowerCase()

  return row?.linked_prs?.find(link => link.repo.toLowerCase() === repo && link.number === ref.number)
}

function applyRowLinks(owner: string, links: LinkedPr[]) {
  setSessions(rows => rows.map(row => (sessionOwnerKey(row) === owner ? { ...row, linked_prs: links } : row)))
}

async function updatePrLink(
  row: SessionInfo,
  action: PrLinkAction,
  ref: PrRef,
  extra: Record<string, unknown> = {}
): Promise<LinkedPr[]> {
  const owner = sessionOwnerKey(row)
  const result = await request(row.id, {
    action,
    number: ref.number,
    repo: ref.repo,
    session_id: row.id,
    ...extra
  })

  const links = Array.isArray(result?.linked_prs) ? result.linked_prs : []
  applyRowLinks(owner, links)

  return links
}

/** Record the PR the ship control just opened for this chat. Best effort: an older backend has no
 *  `session.pr_link`, and the PR itself was created either way. */
export async function linkShipPr(row: SessionInfo | undefined, created: { url: string }): Promise<void> {
  const ref = parsePrUrl(created.url)

  if (!row || !ref) {
    return
  }

  try {
    await updatePrLink(row, 'link', ref, { source: 'ship', url: created.url })
  } catch {
    // The branch-matching auto-link on the gateway catches it on its next pass.
  }
}

/** Turn the gateway's watch on this chat's PR on or off (watching links it first). */
export function setPrWatching(row: SessionInfo, ref: PrRef, watching: boolean, url?: string): Promise<LinkedPr[]> {
  return updatePrLink(row, watching ? 'watch' : 'unwatch', ref, url ? { url } : {})
}

/** Test seam. */
export function setPrLinkRequestForTests(next: PrLinkRequest | null) {
  request = next ?? defaultRequest
}
