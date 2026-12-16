import { useStore } from '@nanostores/react'
import { useEffect, useState } from 'react'

import { $workspaceIsPage } from '@/app/routes'
import { noteActiveTreeGroup, revealTreePane } from '@/components/pane-shell/tree/store'
import { $draftTitles, clearSessionDraft, migrateSessionDraft, savedDraftAt } from '@/store/composer'
import { $activeConnectionId } from '@/store/connections'
import {
  $draftCardMeta,
  type DraftCard,
  listDraftCards,
  moveDraftCard,
  noteDraftCard,
  pruneDraftCards
} from '@/store/draft-cards'
import {
  $activeGatewayProfile,
  $newChatProfile,
  type AgentProfileRoute,
  normalizeProfileKey,
  resolveNewChatOwnerRoute
} from '@/store/profile'
import { requestStartDraftSession } from '@/store/projects'
import {
  $activeSessionId,
  $currentCwd,
  $freshDraftKey,
  $freshDraftReady,
  $newChatWorkspaceTarget,
  $selectedStoredSessionId
} from '@/store/session'
import { $focusedSessionIsTile } from '@/store/session-focus'

/** The new chat in the main view, while it is the chat in front; else null. */
function useOpenDraftKey(): null | string {
  const key = useStore($freshDraftKey)
  const ready = useStore($freshDraftReady)
  const selected = useStore($selectedStoredSessionId)
  const active = useStore($activeSessionId)
  const page = useStore($workspaceIsPage)
  const tile = useStore($focusedSessionIsTile)

  return ready && !selected && !active && !page && !tile ? key : null
}

/** Who the open new chat is for: its pinned agent, else the live profile on this connection. */
function draftOwner(): AgentProfileRoute {
  return (
    resolveNewChatOwnerRoute() ?? {
      connectionId: $activeConnectionId.get() ?? 'local',
      profile: normalizeProfileKey($newChatProfile.get() || $activeGatewayProfile.get())
    }
  )
}

/** The folder the open new chat works in: its chosen target (null = no folder), else the cwd. */
function draftCwd(): null | string {
  const target = $newChatWorkspaceTarget.get()

  return target === undefined ? $currentCwd.get() || null : target
}

/**
 * The Inbox's draft cards, newest first (store/draft-cards.ts). T3 freezes the open draft's card
 * for as long as it stays open, so typing into a blank new chat adds no card until you leave it,
 * and emptying a draft you came back to keeps its card until then.
 */
export function useInboxDrafts(): DraftCard[] {
  const titles = useStore($draftTitles)
  const meta = useStore($draftCardMeta)
  const openKey = useOpenDraftKey()
  const [frozen, setFrozen] = useState<{ key: null | string; listed: boolean }>({ key: null, listed: false })

  if (frozen.key !== openKey) {
    setFrozen({ key: openKey, listed: Boolean(openKey && titles[openKey]) })
  }

  const openListed = frozen.key === openKey && frozen.listed
  const openTitle = openKey ? (titles[openKey] ?? '') : ''

  // Who the draft is for and where it works can change while you type (the project menu, the
  // agent picker), so the record follows the open draft until it is left.
  useEffect(() => {
    if (openKey && openTitle) {
      noteDraftCard(openKey, draftOwner(), draftCwd())
    }
  }, [openKey, openTitle])

  useEffect(() => pruneDraftCards(titles, openKey), [openKey, titles])

  return listDraftCards({ meta, openKey, openListed, savedAt: savedDraftAt, titles })
}

/** How long a reopen waits for the new chat it asked for before giving up on carrying the words. */
const REOPEN_WINDOW_MS = 5_000

/**
 * Open a draft card: the same new chat again, for the same agent in the same folder, holding the
 * words. It starts through the ordinary new-chat path (which gives the draft a fresh key), and
 * the words and the record move to that key the moment it exists, before the composer reads it.
 */
export function reopenDraft(card: DraftCard): void {
  if (card.open) {
    revealTreePane('workspace')
    noteActiveTreeGroup(null)

    return
  }

  const from = card.key
  let stop = () => {}

  const timer = window.setTimeout(() => stop(), REOPEN_WINDOW_MS)

  stop = $freshDraftKey.listen(next => {
    stop()
    window.clearTimeout(timer)

    if (next !== from && migrateSessionDraft(from, next)) {
      moveDraftCard(from, next)
    }
  })

  requestStartDraftSession(card.meta?.cwd ?? null, card.meta?.owner)
}

/** The ×: the words are gone for good. Only offered on a draft that is not open. */
export function discardDraft(card: DraftCard): void {
  clearSessionDraft(card.key)
  moveDraftCard(card.key, null)
}
