import { useStore } from '@nanostores/react'
import { atom, type WritableAtom } from 'nanostores'
import { type DragEvent, useEffect, useLayoutEffect, useState } from 'react'

import {
  $inboxOrder,
  type InboxOrderItem,
  keyForDrop,
  placeInboxItem,
  sortInbox,
  syncInboxOrder
} from '@/store/inbox-order'

const DRAG_TYPE = 'application/x-hermes-inbox-card'

type DropPlace = 'after' | 'before'

/** What a card spreads on itself to be dragged and dropped on. */
export interface InboxCardDrag {
  'data-drop'?: DropPlace
  'data-dragging'?: ''
  draggable: boolean
  onDragEnd: () => void
  onDragLeave: () => void
  onDragOver: (event: DragEvent<HTMLElement>) => void
  onDragStart: (event: DragEvent<HTMLElement>) => void
  onDrop: (event: DragEvent<HTMLElement>) => void
}

interface DragState {
  dragging: null | string
  ordered: readonly InboxOrderItem[]
  record: ReturnType<typeof $inboxOrder.get>
  target: null | { key: string; place: DropPlace }
}

/**
 * One drag object per card key, kept until its own attributes change. The handlers read the drag
 * state at event time, so a card that skipped a render (memoized: a chat switch rebuilds the list
 * but changes nothing on most cards) still drops at the current order.
 */
function dragObjects(
  latest: WritableAtom<DragState>,
  setDragging: (key: null | string) => void,
  setTarget: (next: (current: DragState['target']) => DragState['target']) => void
) {
  const byKey = new Map<string, InboxCardDrag>()

  const end = () => {
    setDragging(null)
    setTarget(() => null)
  }

  const build = (key: string, dragging: boolean, drop: DropPlace | undefined): InboxCardDrag => ({
    'data-dragging': dragging ? '' : undefined,
    'data-drop': drop,
    draggable: true,
    onDragEnd: end,
    onDragLeave: () => setTarget(current => (current?.key === key ? null : current)),
    onDragOver: event => {
      if (!latest.get().dragging || !event.dataTransfer.types.includes(DRAG_TYPE)) {
        return
      }

      event.preventDefault()
      event.dataTransfer.dropEffect = 'move'
      const box = event.currentTarget.getBoundingClientRect()
      const place = event.clientY < box.top + box.height / 2 ? 'before' : 'after'
      setTarget(current => (current?.key === key && current.place === place ? current : { key, place }))
    },
    onDragStart: event => {
      event.dataTransfer.effectAllowed = 'move'
      event.dataTransfer.setData(DRAG_TYPE, key)
      setDragging(key)
    },
    onDrop: event => {
      event.preventDefault()
      const { dragging: current, ordered, record, target } = latest.get()
      const moved = event.dataTransfer.getData(DRAG_TYPE) || current
      const index = ordered.findIndex(item => item.key === key) + (target?.place === 'after' ? 1 : 0)
      const sortKey = moved ? keyForDrop(ordered, moved, index, record) : null

      if (moved && sortKey !== null) {
        placeInboxItem(moved, sortKey)
      }

      end()
    }
  })

  return (key: string, dragging: boolean, drop: DropPlace | undefined): InboxCardDrag => {
    const kept = byKey.get(key)

    if (kept && (kept['data-dragging'] === '') === dragging && kept['data-drop'] === drop) {
      return kept
    }

    const next = build(key, dragging, drop)
    byKey.set(key, next)

    return next
  }
}

/**
 * The Inbox's unpinned chats in their kept order (store/inbox-order.ts), plus drag to move one.
 * Shelving and returning are recorded here too, so a chat back from Settled or Snoozed lists on top.
 */
export function useInboxOrder<T extends InboxOrderItem>(
  active: readonly T[],
  shelvedKeys: readonly string[],
  /** Off while a search lists everything flat: its hits say nothing about shelves. */
  tracking: boolean
) {
  const record = useStore($inboxOrder)
  const ordered = sortInbox(active, record)
  const [dragging, setDragging] = useState<null | string>(null)
  const [target, setTarget] = useState<DragState['target']>(null)
  const activeSignature = active.map(item => item.key).join('\n')
  const shelvedSignature = shelvedKeys.join('\n')
  // The drag state as of the last commit, for the handlers (an atom, not a ref: the handlers are
  // built once, outside render).
  const [latest] = useState(() => atom<DragState>({ dragging, ordered, record, target }))
  const [dragObject] = useState(() => dragObjects(latest, setDragging, setTarget))

  useLayoutEffect(() => {
    latest.set({ dragging, ordered, record, target })
  })

  useEffect(() => {
    if (!tracking) {
      return
    }

    syncInboxOrder(
      shelvedSignature ? shelvedSignature.split('\n') : [],
      activeSignature ? activeSignature.split('\n') : []
    )
  }, [activeSignature, shelvedSignature, tracking])

  const dragFor = (key: string): InboxCardDrag =>
    dragObject(key, dragging === key, target?.key === key && dragging !== key ? target.place : undefined)

  return { dragFor, ordered }
}
