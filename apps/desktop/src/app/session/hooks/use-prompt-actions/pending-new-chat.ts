import { $freshDraftKey } from '@/store/composer'
import { $activeConnectionId } from '@/store/connections'
import { beginPendingNewChat } from '@/store/pending-new-chats'
import { normalizeProfileKey } from '@/store/profile'

import { newChatSendCwd, newChatSendOwner } from '../use-session-actions/new-chat-send-target'

/**
 * The Inbox card for a new chat's first send, from Send until its row exists
 * (store/pending-new-chats.ts). Owner and folder are read the way the create reads them, so the
 * card names the agent and project the chat is being made for. Returns the card's retire call.
 */
export function beginPendingNewChatSend(text: string): () => void {
  const { profile, route } = newChatSendOwner()

  return beginPendingNewChat({
    cwd: newChatSendCwd() || null,
    draftKey: $freshDraftKey.get() || null,
    owner: route ?? { connectionId: $activeConnectionId.get() ?? 'local', profile: normalizeProfileKey(profile) },
    title: text.trim()
  })
}
