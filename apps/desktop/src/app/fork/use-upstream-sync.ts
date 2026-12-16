// Fork-only (FORK.md): mounts the status bar's upstream-sync item in dev and Hermes Dev built runs.
// Dynamic import inside the guard, so packaged upstream builds drop the module (a packaged build has
// no checkout to merge into).
import { useEffect } from 'react'

export function useUpstreamSync() {
  useEffect(() => {
    const forkDev = import.meta.env.DEV || import.meta.env.VITE_HERMES_FORK_DEV === '1'

    // No bridge = not the fork's Electron shell (web app, tests, older preload): nothing to load.
    if (!forkDev || !window.hermesDesktop?.forkSync) {
      return
    }

    let cancelled = false
    let dispose: (() => void) | undefined

    void import('./upstream-sync-item')
      .then(m => {
        if (!cancelled) {
          dispose = m.installUpstreamSync()
        }
      })
      .catch(error => console.warn('[fork] upstream sync item failed to load', error))

    return () => {
      cancelled = true
      dispose?.()
    }
  }, [])
}
