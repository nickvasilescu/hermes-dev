import type { LinkedPr } from '@hermes/shared'

export interface SessionTriageFields {
  /** Backend-owned Settle/Snooze (epoch seconds; `null` = not set). Absent on a backend older than
   *  them: the triage store then keeps its localStorage copy alone (store/session-triage-sync.ts). */
  settled_at?: null | number
  settled_through_run?: boolean | number | null
  snoozed_until?: null | number
  snoozed_at?: null | number
  /** The last input a person sent through prompt.submit. Automatic wakes (background results,
   *  /loop, heartbeat, cron, the PR watcher) never move it, so they never unsettle a chat. */
  last_user_message_at?: null | number
  /** Pull requests linked to the chat, with the gateway PR watcher's `watching` flag. */
  linked_prs?: LinkedPr[] | null
  /** The chat's own auto-settle rule: `'never'` = never settled automatically, `null` = follow the
   *  profile's settings. Absent on a backend older than it (the menu then hides Auto-settle). */
  auto_settle?: 'never' | null
}