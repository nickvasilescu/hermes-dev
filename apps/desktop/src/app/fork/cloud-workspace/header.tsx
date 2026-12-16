import { useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger
} from '@/components/ui/dialog'
import { ErrorBanner } from '@/components/ui/error-state'
import { Tip } from '@/components/ui/tooltip'
import { cloudRequest } from '@/store/cloud-workspace'

import { CloudCleanup } from './cleanup'
import { useCloudCopy } from './copy'
import { CloudPreview } from './preview'
import { CloudReview } from './review'
import { closeCloudTerminal } from './terminal-scope'
import type { CloudProps, CloudResult } from './use-cloud-read'

interface HeaderProps extends CloudProps {
  backend: string
  compact: boolean
}

export function CloudHeader({ backend, compact, sessionId }: HeaderProps) {
  const { cost, pause, t, workspace } = useCloudCopy()
  const [open, setOpen] = useState(false)
  const [status, setStatus] = useState<'failed' | 'pausing' | CloudResult | null>(null)
  const pausing = status === 'pausing'
  const state = typeof status === 'object' ? status?.status : null
  const serial = useRef(0)

  async function refresh(action: 'pause' | 'status' = 'status') {
    const id = ++serial.current
    if (action === 'pause') {
      closeCloudTerminal(sessionId)
    }
    setStatus(action === 'pause' ? 'pausing' : null)
    try {
      const result = await cloudRequest(sessionId, { action })
      if (serial.current === id) {
        setStatus(result.status ? result : 'failed')
      }
    } catch {
      if (serial.current === id) {
        setStatus('failed')
      }
    }
  }

  return (
    <div className="ship-control" data-slot="cloud-workspace">
      <Dialog
        onOpenChange={next => {
          setOpen(next)
          if (next && !pausing) {
            void refresh()
          }
        }}
        open={open}
      >
        <Tip label={workspace} placement="toolbar">
          <DialogTrigger asChild>
            <Button
              aria-label={workspace}
              onPointerDown={event => event.stopPropagation()}
              size={compact ? 'icon-sm' : 'sm'}
              type="button"
              variant="secondary"
            >
              <Codicon name="cloud" />
              {!compact && <span>{workspace}</span>}
            </Button>
          </DialogTrigger>
        </Tip>
        {open && (
          <DialogContent className="max-w-2xl">
            <DialogHeader>
              <DialogTitle>{workspace}</DialogTitle>
              <DialogDescription>{cost}</DialogDescription>
            </DialogHeader>
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-medium">{backend}</span>
              {status === 'failed' ? (
                <ErrorBanner>{t.errors.genericFailure}</ErrorBanner>
              ) : (
                !pausing && (
                  <>
                    <span role="status">{status?.status}</span>
                    <bdi className="min-w-0 flex-1 truncate" dir="ltr">
                      {status?.branch}
                    </bdi>
                  </>
                )
              )}
              <Button
                disabled={pausing}
                loading={!status}
                onClick={() => void refresh()}
                size="sm"
                type="button"
                variant="ghost"
              >
                {t.common.refresh}
              </Button>
              <Button
                disabled={!status || state === 'retired'}
                loading={pausing}
                onClick={() => void refresh('pause')}
                size="sm"
                type="button"
                variant="secondary"
              >
                {pause}
              </Button>
            </div>
            {!pausing && state !== 'retired' && (
              <>
                <CloudPreview sessionId={sessionId} />
                <CloudReview embedded sessionId={sessionId} />
                {state === 'paused' && <CloudCleanup onRetired={() => void refresh()} sessionId={sessionId} />}
              </>
            )}
          </DialogContent>
        )}
      </Dialog>
    </div>
  )
}
