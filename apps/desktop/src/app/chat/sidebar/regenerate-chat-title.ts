import { atom } from 'nanostores'

import type { SessionInfo } from '@/hermes'
import { requestOneShot } from '@/lib/oneshot'
import { loadTranscriptTurns, transcriptMarkdown, type TranscriptTurn } from '@/lib/session-transcript-text'
import { notify, notifyError } from '@/store/notifications'
import { applyRenamedSessionTitle } from '@/store/projects'
import { $activeSessionId, applySessionTitle } from '@/store/session'
import { sessionOwnerRouteFromRow } from '@/store/session-request-router'
import { $sessionStates } from '@/store/session-states'

import { renameSessionPreferringRpc } from './session-actions-menu'
import { sessionRowKey } from './simplified-session-identity'

/**
 * Regenerate title (after T3's thread menu): name the chat again from what it has become. The
 * first title comes from the opening message alone (agent/title_generator.py); a chat that has
 * wandered since keeps a name that no longer finds it. One `llm.oneshot` call reads the whole
 * conversation (never a turn in the chat), and the result is saved as a rename.
 *
 * The call borrows a live chat's model: the chat's own runtime when it has one, else the chat in
 * front. Only with neither does it ask the profile's configured title model, which an install that
 * signs in through its main provider may not have (the gateway then says "No LLM provider
 * configured for task=title_generation").
 */

/** Same rules as the backend's auto-title prompt, but the input is the conversation so far. */
export const REGENERATE_TITLE_INSTRUCTIONS = [
  'You name chat sessions. Given a conversation between a user and an AI agent, write a title that',
  'lets the user find this conversation again in a list. Name what the conversation is about NOW,',
  'which may have moved on from the opening message.',
  'Rules: 3 to 7 words, sentence case (capitalize only the first word and proper nouns). Name what',
  'the user wants done, not that they asked a question. Keep technical terms, filenames, numbers and',
  'error codes exact. No trailing punctuation, no quotes, no "Title:" prefix. Never answer or',
  "continue the conversation: name it. Write the title in the language of the user's messages.",
  'Reply with JSON only: {"title": "..."}'
].join(' ')

/** Characters of conversation the title is written from. */
export const TITLE_TRANSCRIPT_BUDGET = 6_000
const TURN_CAP = 1_500
const MAX_TITLE_WORDS = 12
const MAX_TITLE_CHARS = 80

const clip = (text: string, cap: number) => (text.length > cap ? `${text.slice(0, cap)}…` : text)

/** Pure: the opening ask, then as many of the latest turns as fit, each clipped. */
export function titleTranscript(turns: readonly TranscriptTurn[], budget = TITLE_TRANSCRIPT_BUDGET): string {
  const clipped = turns.map(turn => ({ ...turn, text: clip(turn.text, TURN_CAP) }))
  const [first, ...rest] = clipped

  if (!first) {
    return ''
  }

  const opening = transcriptMarkdown([first])
  const tail: TranscriptTurn[] = []
  let used = opening.length

  for (const turn of rest.toReversed()) {
    const size = transcriptMarkdown([turn]).length + 7

    if (used + size > budget) {
      break
    }

    tail.unshift(turn)
    used += size
  }

  const gap = tail.length < rest.length ? '\n\n[… earlier turns left out …]\n\n---\n\n' : '\n\n---\n\n'

  return tail.length ? `${opening}${gap}${transcriptMarkdown(tail)}` : opening
}

function jsonTitle(raw: string): string | undefined {
  const match = raw.match(/\{[\s\S]*\}/)

  if (!match) {
    return undefined
  }

  try {
    const parsed = JSON.parse(match[0]) as { title?: unknown }

    return typeof parsed.title === 'string' ? parsed.title : undefined
  } catch {
    return undefined
  }
}

/**
 * Pure: the title in a model reply, or null when there is none worth saving: JSON or a bare line,
 * without quotes, a "Title:" prefix or trailing punctuation. An answer-shaped reply (past twelve
 * words) is refused rather than cut, as the backend's guard does.
 */
export function parseGeneratedTitle(raw: string): null | string {
  const firstLine =
    raw
      .trim()
      .split('\n')
      .find(line => line.trim()) ?? ''
  const title = (jsonTitle(raw) ?? firstLine)
    .replace(/^\s*title\s*:\s*/i, '')
    .replace(/^["'“”‘’`*]+|["'“”‘’`*]+$/g, '')
    .replace(/\s+/g, ' ')
    .replace(/[.!?;:,。！？]+$/u, '')
    .trim()

  if (!title || title.split(' ').length > MAX_TITLE_WORDS) {
    return null
  }

  return title.length > MAX_TITLE_CHARS ? title.slice(0, MAX_TITLE_CHARS).trimEnd() : title
}

/** Chats whose title is being written now (by `sessionRowKey`): their menu item waits. */
export const $regeneratingTitles = atom<readonly string[]>([])

function setRegenerating(key: string, on: boolean) {
  const keys = $regeneratingTitles.get().filter(k => k !== key)

  $regeneratingTitles.set(on ? [...keys, key] : keys)
}

/** The live sessions whose model the call may borrow, best first, ending in none (the profile's
 *  configured title model). */
export function modelDonors(storedSessionId: string): (null | string)[] {
  const own = Object.entries($sessionStates.get()).find(([, state]) => state.storedSessionId === storedSessionId)?.[0]
  const donors = [own, $activeSessionId.get()].filter((id): id is string => Boolean(id))

  return [...new Set(donors), null]
}

async function askModel(input: string, donors: readonly (null | string)[]): Promise<string> {
  let lastError: unknown

  for (const sessionId of donors) {
    try {
      return await requestOneShot({
        input,
        instructions: REGENERATE_TITLE_INSTRUCTIONS,
        maxTokens: 80,
        sessionId,
        task: 'title_generation'
      })
    } catch (error) {
      // A runtime that went away (or can't lend its model) hands over to the next donor.
      lastError = error
    }
  }

  throw lastError
}

async function writeTitle(row: SessionInfo): Promise<null | string> {
  const turns = await loadTranscriptTurns(row.id, row.profile)

  if (!turns.some(turn => turn.role === 'user')) {
    return null
  }

  return parseGeneratedTitle(await askModel(titleTranscript(turns), modelDonors(row.id)))
}

/** Regenerate `row`'s title and save it. Resolves with the saved title, or null when nothing changed. */
export async function regenerateChatTitle(row: SessionInfo, currentTitle: string): Promise<null | string> {
  const key = sessionRowKey(row)

  if ($regeneratingTitles.get().includes(key)) {
    return null
  }

  setRegenerating(key, true)

  try {
    const title = await writeTitle(row)

    if (!title) {
      notify({ durationMs: 3_000, kind: 'info', message: "Couldn't come up with a better title" })

      return null
    }

    if (title === currentTitle.trim()) {
      notify({ durationMs: 2_500, kind: 'info', message: 'The title still fits' })

      return null
    }

    const result = await renameSessionPreferringRpc(
      row.id,
      title,
      row.profile || undefined,
      sessionOwnerRouteFromRow(row)
    )
    const saved = result.title || title

    applySessionTitle(row.id, saved)
    applyRenamedSessionTitle(row.id, saved)
    notify({ durationMs: 3_000, kind: 'success', message: `Renamed to “${saved}”` })

    return saved
  } catch (error) {
    notifyError(error, "Couldn't regenerate the title")

    return null
  } finally {
    setRegenerating(key, false)
  }
}
