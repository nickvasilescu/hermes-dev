import { useStore } from '@nanostores/react'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'
import type { HermesShipPr } from '@/global'
import { SHIP_COPY as C } from '@/lib/ship-copy'
import { notifyError } from '@/store/notifications'
import { $sessions } from '@/store/session'
import { parsePrUrl, prLinkFor, rowTracksPrLinks, setPrWatching } from '@/store/session-pr-links'

interface PrWatchToggleProps {
  pr: Pick<HermesShipPr, 'number' | 'state' | 'url'>
  sessionId: null | string
}

/** The PR card's eye: the gateway watches this chat's PR and wakes the agent on its checks,
 *  reviews, conflicts and merge. Only for an open PR, on a backend whose rows track links. */
export function PrWatchToggle({ pr, sessionId }: PrWatchToggleProps) {
  const sessions = useStore($sessions)
  const [pending, setPending] = useState<boolean | null>(null)
  const row = sessionId ? sessions.find(session => session.id === sessionId) : undefined
  const ref = parsePrUrl(pr.url)

  if (!rowTracksPrLinks(row) || !ref || pr.state !== 'open') {
    return null
  }

  const watching = pending ?? Boolean(prLinkFor(row, ref)?.watching)
  const label = watching ? C.stopWatchingPr : C.watchPr

  const toggle = () => {
    setPending(!watching)
    setPrWatching(row, ref, !watching, pr.url).then(
      () => setPending(null),
      (error: unknown) => {
        setPending(null)
        notifyError(error, C.watchFailed)
      }
    )
  }

  return (
    <Tip label={label}>
      <Button
        aria-label={label}
        aria-pressed={watching}
        data-slot="ship-pr-watch"
        data-watching={watching ? '' : undefined}
        onClick={toggle}
        size="sm"
        variant="ghost"
      >
        <Codicon name={watching ? 'eye' : 'eye-closed'} />
      </Button>
    </Tip>
  )
}
