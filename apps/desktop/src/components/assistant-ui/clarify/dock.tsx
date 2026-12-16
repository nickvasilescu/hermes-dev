import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'
import { useLayoutEffect, useMemo } from 'react'

import { sessionClarifyRequest } from '@/store/clarify'

import { ClarifyToolPending } from './pending'

// A transcript can also be rendered without a composer. Only yield its inline
// controls to a dock mounted for this runtime, never to the foreground chat's.
const $docks = atom(new Map<symbol, string>())
export function useClarifyDock(sessionId: null | string) {
  const docks = useStore($docks)
  return Boolean(sessionId && [...docks.values()].includes(sessionId))
}

export function ClarifyDock({ enabled, sessionId: runtime }: { enabled: boolean; sessionId: string | null }) {
  const sessionId = enabled ? runtime : null
  const request = useStore(useMemo(() => sessionClarifyRequest(sessionId), [sessionId]))
  useLayoutEffect(() => {
    if (!sessionId) {
      return
    }
    const token = Symbol()
    $docks.set(new Map($docks.get()).set(token, sessionId))
    return () => {
      const next = new Map($docks.get())
      next.delete(token)
      $docks.set(next)
    }
  }, [sessionId])
  if (!sessionId || !request?.questions.length) {
    return null
  }
  return (
    <div
      className="mx-1 min-h-0 max-h-[42dvh] overflow-y-auto overscroll-contain rounded-xl bg-(--ui-bg-elevated) px-2"
      data-slot="pending-clarify-dock"
      key={request.requestId}
    >
      <ClarifyToolPending request={request} undelivered={false} />
    </div>
  )
}
