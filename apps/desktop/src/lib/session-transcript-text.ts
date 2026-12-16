import type { ProfileScope } from '@/hermes'
import { getAllSessionMessages } from '@/hermes'
import { type ChatMessage, partsText, toChatMessages } from '@/lib/chat-messages'

/** One turn of a chat as a person reads it: who spoke and what they said. */
export interface TranscriptTurn {
  role: 'assistant' | 'user'
  text: string
}

/**
 * Pure: the words of a chat, without tool rows, hidden machine turns or error cards. A tool-using
 * reply arrives as several assistant bubbles; consecutive turns by one speaker read as one.
 */
export function transcriptTurns(messages: readonly ChatMessage[]): TranscriptTurn[] {
  const turns: TranscriptTurn[] = []

  for (const message of messages) {
    const text = partsText(message.parts).trim()

    if (message.hidden || !text || (message.role !== 'user' && message.role !== 'assistant')) {
      continue
    }

    const last = turns.at(-1)

    if (last?.role === message.role) {
      last.text = `${last.text}\n\n${text}`
    } else {
      turns.push({ role: message.role, text })
    }
  }

  return turns
}

/** Pure: turns as markdown, one bold speaker label per turn. */
export function transcriptMarkdown(
  turns: readonly TranscriptTurn[],
  labels: Record<TranscriptTurn['role'], string> = { assistant: 'Agent', user: 'You' }
): string {
  return turns.map(turn => `**${labels[turn.role]}:**\n\n${turn.text}`).join('\n\n---\n\n')
}

/** A stored chat's turns, read from its owning profile. */
export async function loadTranscriptTurns(sessionId: string, profile?: ProfileScope): Promise<TranscriptTurn[]> {
  const { messages } = await getAllSessionMessages(sessionId, profile)

  return transcriptTurns(toChatMessages(messages))
}
