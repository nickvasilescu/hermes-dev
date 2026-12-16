import { useEffect, useRef } from 'react'

import type { SessionInfo } from '@/hermes'
import { nextInboxKey, registerInboxAdvance } from '@/store/inbox-advance'
import { $focusedSessionIsTile, $focusedStoredSessionId } from '@/store/session-focus'
import { $sessionTiles, closeSessionTile } from '@/store/session-states'
import { $sessionTriage, type SessionTriageRecord } from '@/store/session-triage'

import type { SessionTriageControls } from '../session-row-triage'
import { startSimplifiedAgentSession } from '../simplified-new-session-model'
import { sessionRowKey } from '../simplified-session-identity'

/** One Inbox card as the advance sees it, in the order shown. */
export interface AdvanceCard {
  /** A Bot Chat opens through Bot Mode, in a tab of its own: it never moves into the main view. */
  bot: boolean
  /** The stored ids this card's chat can be focused under (a Bot Chat has several). */
  ids: () => readonly string[]
  key: string
  open: () => void
  row: SessionInfo
}

const isOpenTab = (id: string) => $sessionTiles.get().some(tile => tile.storedSessionId === id)

function closeTabsOf(ids: readonly string[]) {
  for (const id of ids) {
    if (isOpenTab(id)) {
      closeSessionTile(id)
    }
  }
}

const focusedCard = (cards: readonly AdvanceCard[]) => {
  const focused = $focusedStoredSessionId.get()

  return focused ? cards.find(card => card.ids().includes(focused)) : undefined
}

/**
 * Planned before the chat is parked or sent to, since that can change the list: what to open
 * once you leave the card `from`. Null when `from` is not the chat on screen, because work on a
 * chat in the background never moves the view.
 */
function planLeave(cards: readonly AdvanceCard[], from: AdvanceCard, wrap: boolean): (() => void) | null {
  if (focusedCard(cards) !== from) {
    return null
  }

  const nextKey = nextInboxKey(
    cards.map(card => card.key),
    from.key,
    wrap
  )

  const next = cards.find(card => card.key === nextKey)
  const fromMain = !$focusedSessionIsTile.get()

  return () => {
    if (!next) {
      startSimplifiedAgentSession({
        connectionId: from.row.connection_id || null,
        profile: from.row.profile || 'default'
      })

      return
    }

    // Main stays the one view: the next chat moves into it rather than fronting a tab beside it.
    if (fromMain && !next.bot) {
      closeTabsOf(next.ids())
    }

    next.open()
  }
}

/** Pure: the chats a triage write just parked, i.e. newly settled or snoozed. A rebase of a settled
 *  run's time or an undo is not a park. */
export function newlyParkedKeys(before: SessionTriageRecord, after: SessionTriageRecord): Set<string> {
  const parked = new Set<string>()

  for (const [key, entry] of Object.entries(after)) {
    const was = before[key]
    const settledNow = entry.settledAt !== undefined && was?.settledAt === undefined
    const snoozedNow = entry.snoozedUntil !== undefined && entry.snoozedUntil !== was?.snoozedUntil

    if (settledNow || snoozedNow) {
      parked.add(key)
    }
  }

  return parked
}

/**
 * Wraps the Inbox's Settle and Snooze so parking the chat on screen opens the next card (and
 * closes the parked chat's tab), and registers ⌘⇧S / ⌘Enter while the Inbox is mounted.
 *
 * Settles that don't go through a card follow the same rule (T3 advances on any settle): merging
 * the chat's PR with "settle this chat", Clean up, settling its agent. The triage store is watched
 * and, when the chat on screen is parked, the card after it opens. The list read is the one from
 * before the write, so the parked card still marks the place.
 */
export function useInboxAdvance(
  cards: readonly AdvanceCard[],
  settled: readonly SessionInfo[],
  triage: SessionTriageControls | undefined
): SessionTriageControls | undefined {
  const latest = useRef({ cards, settled, triage })
  latest.current = { cards, settled, triage }

  // A park through the wrapped Settle/Snooze advances itself; the store watcher stands down for it.
  const parking = useRef(false)

  const park = (row: SessionInfo, act: () => void) => {
    const key = sessionRowKey(row)
    const card = latest.current.cards.find(entry => entry.key === key)
    const leave = card ? planLeave(latest.current.cards, card, true) : null

    parking.current = true

    try {
      act()
    } finally {
      parking.current = false
    }

    // A settled or snoozed chat is out of your way: its tab goes with it.
    closeTabsOf(card?.ids() ?? [row.id])
    leave?.()
  }

  useEffect(() => {
    let before = $sessionTriage.get()

    // `listen` runs synchronously inside the write, before React drops the parked card.
    return $sessionTriage.listen(after => {
      const parked = newlyParkedKeys(before, after)
      before = after

      const shown = latest.current.cards
      const card = focusedCard(shown)

      if (parking.current || !card || !parked.has(card.key)) {
        return
      }

      const leave = planLeave(shown, card, true)
      closeTabsOf(card.ids())
      leave?.()
    })
  }, [])

  useEffect(
    () =>
      registerInboxAdvance({
        planSendAdvance: () => {
          const card = focusedCard(latest.current.cards)
          const leave = card ? planLeave(latest.current.cards, card, false) : null
          const focusedAtSend = $focusedStoredSessionId.get()

          // The send resolves later: if you went to another chat meanwhile, stay there.
          return leave && (() => $focusedStoredSessionId.get() === focusedAtSend && leave())
        },
        toggleSettleOpen: () => {
          const { cards: shown, settled: shelf, triage: controls } = latest.current
          const card = focusedCard(shown)

          if (controls && card) {
            park(card.row, () => controls.settle(card.row))

            return true
          }

          const focused = $focusedStoredSessionId.get()
          const parked = shelf.find(row => row.id === focused)

          if (controls && parked) {
            controls.unsettle(parked)

            return true
          }

          return false
        }
      }),
    []
  )

  if (!triage) {
    return undefined
  }

  return {
    ...triage,
    settle: row => park(row, () => triage.settle(row)),
    snooze: (row, until) => park(row, () => triage.snooze(row, until))
  }
}
