import { useStore } from '@nanostores/react'
import { useId, useState } from 'react'

import { useBotChatPresentation } from '@/app/chat/bot-chat-presentation'
import { useStoreSelector } from '@/lib/use-session-slice'
import { $queuedPromptsBySession, isLostQueueEntry } from '@/store/composer-queue'
import { $collapsedStatusDrawers, setStatusDrawerCollapsed, statusDrawerKey } from '@/store/composer-status-drawer'
import { $activeConnectionId } from '@/store/connections'
import { $activeGatewayProfile, normalizeProfileKey } from '@/store/profile'
import { isSessionOwnerRoute } from '@/store/session-request-router'
import { $attentionSessionIds, knownOwnerForSession } from '@/store/session-states'

import { useComposerScope } from '../scope'

interface StatusDrawerSurface {
  /** This composer folds into the compact controls (redesigned, not the HUD, compact viewport). */
  compact: boolean
  /** The setup chat, which renders no drawer toggle. */
  setupChat: boolean
}

function useDrawerIdentity(sessionKey: string | null) {
  const scope = useComposerScope()
  const activeProfile = useStore($activeGatewayProfile)
  const activeConnection = useStore($activeConnectionId)
  const owner = knownOwnerForSession(sessionKey)
  const route = isSessionOwnerRoute(owner) ? owner : null

  const profile = normalizeProfileKey(
    route?.profile ?? (typeof owner === 'string' ? owner : (scope.profile ?? activeProfile))
  )

  const targetProfile = normalizeProfileKey(route?.targetProfile ?? profile)
  const connectionId = route ? (route.connectionId ?? null) : owner ? null : (scope.connectionId ?? activeConnection)
  const ownerKey = JSON.stringify([connectionId, profile, targetProfile])
  const key = sessionKey ? statusDrawerKey({ connectionId, profile, targetProfile, sessionId: sessionKey }) : null

  return { key, ownerKey }
}

/** The compact composer starts its drawer collapsed. Every other composer keeps its saved drawer
 *  state, at any width: the HUD is 620px wide (compact) and, like the setup chat, renders no toggle
 *  to reopen a collapsed drawer with. */
export function useStatusDrawer(sessionKey: string | null, { compact, setupChat }: StatusDrawerSurface) {
  const { mode } = useBotChatPresentation()
  const lost = useStoreSelector($queuedPromptsBySession, queues =>
    Boolean(sessionKey && queues[sessionKey]?.some(isLostQueueEntry))
  )
  const waiting = useStoreSelector($attentionSessionIds, ids => Boolean(sessionKey && ids.includes(sessionKey)))
  const keepOpen = mode === 'messages' || lost || waiting
  const compactDefault = compact && !setupChat
  const { key, ownerKey } = useDrawerIdentity(sessionKey)
  const saved = useStoreSelector($collapsedStatusDrawers, keys => key !== null && keys.includes(key))
  const draftKey = key ?? ownerKey
  const [draft, setDraft] = useState({ key: draftKey, collapsed: false })
  // Compact viewports (< 640px) default the status/git strip collapsed locally
  // without mutating desktop's persisted `$collapsedStatusDrawers`.
  const [compactLocal, setCompactLocal] = useState({ key: draftKey, collapsed: true })

  // Unsaved drafts have no durable preference. Never carry their choice into
  // a stored conversation selected from the sidebar or a subsequent new chat.
  if (draft.key !== draftKey) {
    setDraft({ key: draftKey, collapsed: false })
  }

  if (compactLocal.key !== draftKey) {
    setCompactLocal({ key: draftKey, collapsed: true })
  }

  const desktopCollapsed = key ? saved : draft.key === draftKey && draft.collapsed
  const collapsed = compactDefault ? (compactLocal.key === draftKey ? compactLocal.collapsed : true) : desktopCollapsed

  // Stable ids for the two drawer regions (status stack, coding row) their toggles control.
  const statusDrawerId = useId()
  const codingDrawerId = useId()

  return {
    codingDrawerId,
    // Messages keep the safety and queue rows accessible even on a compact screen.
    collapsed: !keepOpen && collapsed,
    mode,
    showControls: !setupChat && !keepOpen,
    statusDrawerId,
    toggle: () => {
      if (compactDefault) {
        setCompactLocal({ key: draftKey, collapsed: !collapsed })

        return
      }

      if (key) {
        setStatusDrawerCollapsed(key, !collapsed)
      } else {
        setDraft({ key: draftKey, collapsed: !collapsed })
      }
    }
  }
}
