/** Re-anchor the transcript once when the window comes back to the foreground (tab shown or
 *  window focused), one frame later, while `shouldReanchor` still holds. */
export function subscribeToThreadForeground(shouldReanchor: () => boolean, onReanchor: () => void): () => void {
  let frameId: number | null = null
  let framePending = false

  const onForeground = () => {
    if (framePending || document.visibilityState !== 'visible' || !shouldReanchor()) {
      return
    }

    framePending = true

    const scheduledId = requestAnimationFrame(() => {
      frameId = null
      framePending = false

      if (document.visibilityState === 'visible' && shouldReanchor()) {
        onReanchor()
      }
    })

    // Browser callbacks are asynchronous; the guard also keeps synchronous
    // requestAnimationFrame test doubles from leaving a completed frame pending.
    if (framePending) {
      frameId = scheduledId
    }
  }

  document.addEventListener('visibilitychange', onForeground)
  window.addEventListener('focus', onForeground)

  return () => {
    document.removeEventListener('visibilitychange', onForeground)
    window.removeEventListener('focus', onForeground)

    if (frameId !== null) {
      cancelAnimationFrame(frameId)
    }

    frameId = null
    framePending = false
  }
}
