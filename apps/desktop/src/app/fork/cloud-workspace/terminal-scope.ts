import { atom } from 'nanostores'

/** The persistent host owns the window's terminal shortcuts even while the drawer is closed.
 * Don't queue a local tab to spring to life later, or close a hidden local shell. */
// A resume owns the shortcuts too, but has no drawer to close yet.
const RESUMING = Symbol('resuming')
export const $cloudTerminalOwner = atom<string | typeof RESUMING | null>(null)

export function claimCloudTerminal(sessionId: string | undefined) {
  $cloudTerminalOwner.set(sessionId ?? RESUMING)

  return () => {
    $cloudTerminalOwner.set(null)
  }
}

export function cloudTerminalOwner() {
  return $cloudTerminalOwner.get()
}

// The drawer may be hidden when Pause is clicked. Stop its pump synchronously, before the
// pause request, so a scheduled read cannot immediately wake the workspace again.
const drawers = new Map<string, () => void>()

export function registerDrawer(sessionId: string, close: () => void) {
  drawers.set(sessionId, close)

  return () => {
    if (drawers.get(sessionId) === close) {
      drawers.delete(sessionId)
    }
  }
}

export function closeCloudTerminal(sessionId: string) {
  drawers.get(sessionId)?.()
}
