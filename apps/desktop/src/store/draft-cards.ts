import { Codecs, persistentAtom } from '@/lib/persisted'

import { isFreshDraftScope } from './composer'
import type { AgentProfileRoute } from './profile'

/**
 * Draft cards in the Inbox view (after T3 Code's `SidebarDraftBlock`): a new chat you typed into
 * but never sent gets a card above the chats, so leaving it never strands the words. A blank new
 * chat has none, and a sent one becomes its chat's own card.
 *
 * The text already lives in the composer's draft stash, keyed by the new chat's draft key
 * (`__new__:<uuid>`). This store only remembers what the stash cannot say: who the draft was for
 * and the folder it was in, so reopening it starts the same new chat.
 */
export interface DraftCardMeta {
  /** When the draft first had words in it (ms). Cards list newest first. */
  createdAt: number
  /** Null: no folder (Home). */
  cwd: null | string
  owner: AgentProfileRoute
}

export type DraftCardMetaRecord = Record<string, DraftCardMeta>

const isMeta = (value: unknown): value is DraftCardMeta => {
  const meta = value as DraftCardMeta | null

  return Boolean(
    meta &&
    typeof meta.createdAt === 'number' &&
    (meta.cwd === null || typeof meta.cwd === 'string') &&
    typeof meta.owner?.connectionId === 'string' &&
    typeof meta.owner?.profile === 'string'
  )
}

export const $draftCardMeta = persistentAtom<DraftCardMetaRecord>(
  'hermes.desktop.inboxDraftCards.v1',
  {},
  Codecs.json(value =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).filter(([key, meta]) => isFreshDraftScope(key) && isMeta(meta)))
      : {}
  )
)

export interface DraftCard {
  key: string
  meta: DraftCardMeta | undefined
  /** The draft is the new chat on screen. */
  open: boolean
  /** What the words would be called; empty while there are none (an open draft emptied in place). */
  title: string
}

export interface DraftCardInput {
  meta: DraftCardMetaRecord
  /** The new chat on screen, if one is. */
  openKey: null | string
  /** Whether the open draft had a card when it was opened. While it stays open its card neither
   *  appears (typing into a blank new chat) nor vanishes (emptying a draft you came back to). */
  openListed: boolean
  /** When each draft was last saved: the order for a draft with no meta (one from before cards). */
  savedAt: (key: string) => number | undefined
  titles: Readonly<Record<string, string>>
}

/** The cards to show, newest first. */
export function listDraftCards({ meta, openKey, openListed, savedAt, titles }: DraftCardInput): DraftCard[] {
  const keys = new Set(Object.keys(titles).filter(key => isFreshDraftScope(key) && titles[key]))

  if (openKey) {
    if (openListed) {
      keys.add(openKey)
    } else {
      keys.delete(openKey)
    }
  }

  const at = (key: string) => meta[key]?.createdAt ?? savedAt(key) ?? 0

  return [...keys]
    .sort((a, b) => at(b) - at(a))
    .map(key => ({ key, meta: meta[key], open: key === openKey, title: titles[key] ?? '' }))
}

/** Record who the open draft is for and where, keeping when it began. */
export function noteDraftCard(key: string, owner: AgentProfileRoute, cwd: null | string, now = Date.now()) {
  const current = $draftCardMeta.get()
  const previous = current[key]

  if (
    previous &&
    previous.cwd === cwd &&
    previous.owner.connectionId === owner.connectionId &&
    previous.owner.profile === owner.profile &&
    previous.owner.targetProfile === owner.targetProfile
  ) {
    return
  }

  $draftCardMeta.set({ ...current, [key]: { createdAt: previous?.createdAt ?? now, cwd, owner } })
}

/** Carry a draft's meta to the key it moved to (reopening re-keys it), or drop it (`to` null). */
export function moveDraftCard(from: string, to: null | string) {
  const current = $draftCardMeta.get()

  if (!(from in current)) {
    return
  }

  const { [from]: meta, ...rest } = current
  $draftCardMeta.set(to ? { ...rest, [to]: meta! } : rest)
}

/** Forget meta for drafts that no longer hold words (sent, emptied or discarded). */
export function pruneDraftCards(titles: Readonly<Record<string, string>>, keep: null | string) {
  const current = $draftCardMeta.get()
  const stale = Object.keys(current).filter(key => !titles[key] && key !== keep)

  if (stale.length) {
    $draftCardMeta.set(Object.fromEntries(Object.entries(current).filter(([key]) => !stale.includes(key))))
  }
}
