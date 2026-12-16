import { createContext, use } from 'react'

import type { BotChatMode } from '@/app/chat/bot-chat-presentation'
import { usePromptPinActive } from '@/store/prompt-pin'

export const MessageMode = createContext<BotChatMode>(undefined)

/** A direct message scrolls away whole, including its attachments. Both the
 * visual clamp and scroll anchoring must agree on whether the prompt pins. */
export function useThreadPromptPin() {
  const pinned = usePromptPinActive()
  return pinned && use(MessageMode) !== 'messages'
}
