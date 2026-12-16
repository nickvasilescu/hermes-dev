import type { ReactNode } from 'react'

import { ActionsContextMenu, renderActionItem } from '@/components/ui/actions-menu'
import type { DraftCard } from '@/store/draft-cards'

import { copyToClipboard } from '../session-menu-extras'

import { discardDraft } from './portal-inbox-drafts'

/** A draft card's right-click menu (after T3's draft menu): copy its folder, or throw the words
 *  away. The open draft has no Discard, as it has no ×: emptying the composer does that. */
export function DraftCardContextMenu({ card, children }: { card: DraftCard; children: ReactNode }) {
  const cwd = card.meta?.cwd || ''
  const discardable = !card.open

  return (
    <ActionsContextMenu
      ariaLabel="Draft actions"
      disabled={!cwd && !discardable}
      items={kit => (
        <>
          {cwd &&
            renderActionItem(kit, {
              icon: 'copy',
              key: 'copy-path',
              label: 'Copy path',
              onSelect: () => void copyToClipboard('the path', () => cwd)
            })}
          {cwd && discardable && <kit.Separator />}
          {discardable &&
            renderActionItem(kit, {
              className: 'text-destructive focus:text-destructive',
              icon: 'trash',
              key: 'discard',
              label: 'Discard draft',
              onSelect: () => discardDraft(card),
              variant: 'destructive'
            })}
        </>
      )}
    >
      {children}
    </ActionsContextMenu>
  )
}
