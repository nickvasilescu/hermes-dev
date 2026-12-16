import { computed } from 'nanostores'

import { persistentAtom } from '@/lib/persisted'
import { $inboxAvailable } from '@/store/inbox'

/** Inbox is this fork's default. The upstream suites pin the Agents layout, so they keep it. */
const INBOX_BY_DEFAULT = import.meta.env.MODE !== 'test'

/** The redesigned sidebar lists chats as Inbox cards (true) or by agent (false). Global. */
export const $portalInboxView = persistentAtom<boolean>('hermes.desktop.portalInboxView', INBOX_BY_DEFAULT, {
  decode: raw => raw === 'true',
  encode: value => String(value)
})

/** The rail's Inbox page lists scheduled-job results. The Inbox view shows them as cards
 *  among the chats, so the rail offers the page only outside that view. */
export const $railInboxAvailable = computed(
  [$inboxAvailable, $portalInboxView],
  (available, inboxView) => available && !inboxView
)
