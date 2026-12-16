import { sessionRowKey } from '@/app/chat/sidebar/simplified-session-identity'
import { persistentAtom } from '@/lib/persisted'
import { autoSettleAllowed } from '@/store/chat-auto-settle'
import { $pinnedSessionIds } from '@/store/layout'
import { $selectedStoredSessionId, lineageAliases } from '@/store/session'
import { $sessionDotStateById, hasLiveTurn } from '@/store/session-dot-state'
import { $sessionTriage, offerTriageUndo, settleSessions } from '@/store/session-triage'
import { rowTriageEntry } from '@/store/session-triage-sync'
import type { WorkThread } from '@/store/work-threads'
import type { SessionInfo } from '@/types/hermes'

// Persist only opaque receipt IDs, never task text. A user decision (including Undo)
// wins over a repeated snapshot, even when Desktop reopens with an empty cache.
const handled = persistentAtom<string[]>('hermes.desktop.workThreadTriage.v1', [], {
  decode: raw => {
    const value = JSON.parse(raw) as unknown
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
  },
  encode: JSON.stringify
})

export function fileReportedWork(connectionId: string, items: [WorkThread, SessionInfo][], rows: SessionInfo[]) {
  const previous = handled.get()
  const seen = new Set(previous)
  const keys = new Set<string>()
  for (const [thread, row] of items) {
    if (!thread.receipt) {
      continue
    }
    const token = JSON.stringify([connectionId, thread.profile, thread.receipt])
    if (seen.has(token)) {
      continue
    }
    const key = sessionRowKey(row)
    const aliases = lineageAliases(row.id, rows)
    if (
      $sessionTriage.get()[key] ||
      rowTriageEntry(row) ||
      row.pinned ||
      row.linked_prs?.some(pr => pr.state === 'open') ||
      !autoSettleAllowed(row) ||
      aliases.some(id => $pinnedSessionIds.get().includes(id))
    ) {
      seen.add(token)
      continue
    }
    if (thread.state !== 'completed' || !thread.verified || !thread.reported) {
      continue
    }
    if ((row.last_user_message_at ?? 0) > thread.updated_at || row.hidden || row.archived) {
      seen.add(token)
      continue
    }
    if (
      aliases.some(id => id === $selectedStoredSessionId.get() || hasLiveTurn($sessionDotStateById.get()[id] ?? 'idle'))
    ) {
      continue
    }
    seen.add(token)
    keys.add(key)
  }
  if (seen.size !== previous.length) {
    handled.set([...seen].slice(-2000))
  }
  if (keys.size) {
    offerTriageUndo({
      kind: 'settled',
      previous: settleSessions([...keys]),
      message: count => (count === 1 ? 'Settled finished work' : `Settled ${count} finished chats`),
      undoLabel: 'Undo'
    })
  }
}
