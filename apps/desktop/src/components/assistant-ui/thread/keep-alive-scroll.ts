export interface HiddenScrollSnapshot {
  budget: number
  key: string | null | undefined
  signature: string
  storageKey: string
}

/** True when a kept-alive transcript's rendered turns and budget stayed intact while hidden, so the
 *  reveal's first restore write lands on the final position and needs no visibility mask. Decided
 *  from structure alone: neither hiding nor revealing reads layout (the reveal commit can report a
 *  transient scrollTop, and a read inside a just-hidden slot forces a layout of skipped rows). */
export function isHiddenScrollPreserved(
  snapshot: HiddenScrollSnapshot | null,
  current: HiddenScrollSnapshot,
  hasGroups: boolean
): boolean {
  return Boolean(
    snapshot &&
    hasGroups &&
    snapshot.key === current.key &&
    snapshot.storageKey === current.storageKey &&
    snapshot.signature === current.signature &&
    current.budget >= snapshot.budget
  )
}
