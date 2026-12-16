import './bot-chat-messages.css'

import { map } from 'nanostores'

import { sessionTabScope } from '@/components/chat-agent-tab'
import { useStoreSelector, useStoresSelector } from '@/lib/use-session-slice'
import { $hudMode } from '@/store/hud'
import { $botChatScopes, $sessionTiles } from '@/store/session-states'
import { $portalShell } from '@/store/shell-variant'

import { useSessionView } from './session-view'

// Bot Mode also opens ordinary work threads. Only its canonical 1:1 open carries
// the registry caption. Look up the pane's own stored id, including pooled panes,
// not the focused profile or the editable title of a sidebar row.
function useBotChatKey(headerSessionId?: string | null) {
  const { $storedId } = useSessionView()
  return useStoresSelector([$storedId, $sessionTiles, $botChatScopes, $portalShell, $hudMode], () => {
    const id = headerSessionId === undefined ? $storedId.get() : headerSessionId
    if (!id || !$portalShell.get() || $hudMode.get()) {
      return undefined
    }
    const scope = sessionTabScope(id)
    return scope?.workspaceMode === 'bots' &&
      scope.workspaceOwnerKey?.startsWith('bot:') &&
      scope.workspaceTabTitle === 'Bot Chat'
      ? JSON.stringify([scope.workspaceOwnerKey, id])
      : undefined
  })
}

// The dock and transcript are siblings, and several kept-alive transcripts can
// share a dock. This override lives only for the window, never in preferences.
const $details = map<Record<string, true>>()
export type BotChatMode = 'messages' | 'details' | undefined

export function useBotChatPresentation(headerSessionId?: string | null) {
  const key = useBotChatKey(headerSessionId)
  const expanded = useStoreSelector($details, details => Boolean(key && details[key]))
  const mode: BotChatMode = key ? (expanded ? 'details' : 'messages') : undefined
  const setDetails = (show: boolean) => {
    if (key) {
      $details.setKey(key, show ? true : undefined)
    }
  }
  return { mode, setDetails }
}
