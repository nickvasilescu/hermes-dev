import { Button, Codicon, openExternalLink } from '@hermes/plugin-sdk'
import { useEffect, useId, useRef, useState } from 'react'

import { orgoBridge } from './live-canvas'
import { attachMacInput } from './mac-input'
import { ScreenLoader } from './screen-loader'
import { type ComputerTarget, orgoUrl } from './target'

// Orgo's native websockify endpoint for machines without the Linux relay.
export function OrgoScreen({ machine, onBack }: { machine: ComputerTarget & { os?: string }; onBack: () => void }) {
  const host = useRef<HTMLDivElement>(null)
  const [attempt, retry] = useState(0)
  const [state, setState] = useState<'loading' | 'live' | 'failed'>('loading')
  const { computerId } = machine
  const mac = machine.os === 'macos'
  const filterId = useId()
  useEffect(() => {
    let disposed = false
    let release: (() => void) | undefined
    let disconnect: (() => void) | undefined
    setState('loading')
    const failed = () => {
      if (!disposed) {
        release?.()
        setState('failed')
      }
    }
    const timeout = setTimeout(() => {
      failed()
      disposed = true
      release?.()
      disconnect?.()
    }, 30000)
    async function start() {
      const [{ default: RFB }, password] = await Promise.all([
        import('@novnc/novnc'),
        orgoBridge()?.screenPassword?.(computerId)
      ])
      if (disposed || !host.current) {
        return
      }
      if (!password) {
        failed()
        return
      }
      const client = new RFB(
        host.current,
        `wss://www.orgo.ai/desktops/${computerId}/ws/websockify?token=${encodeURIComponent(password)}`,
        { credentials: { password } }
      )
      disconnect = () => client.disconnect()
      client.scaleViewport = true
      client.resizeSession = false
      client.addEventListener('connect', () => {
        clearTimeout(timeout)
        if (!disposed) {
          const canvas = host.current?.querySelector('canvas')
          if (mac && canvas) {
            release = attachMacInput(canvas, client, computerId)
            canvas.focus()
          }
          setState('live')
        }
      })
      client.addEventListener('disconnect', failed)
      client.addEventListener('securityfailure', failed)
      client.addEventListener('credentialsrequired', failed)
    }
    void start().catch(failed)
    return () => {
      clearTimeout(timeout)
      disposed = true
      release?.()
      disconnect?.()
    }
  }, [attempt, computerId, mac])
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-8 shrink-0 items-center gap-2 px-2 text-xs">
        <Button aria-label="All computers" onClick={onBack} size="icon-xs" variant="ghost">
          <Codicon name="arrow-left" />
        </Button>
        <span className="min-w-0 flex-1 truncate font-medium">{machine.name}</span>
        <Button aria-label="Reconnect" onClick={() => retry(n => n + 1)} size="icon-xs" variant="ghost">
          <Codicon name="refresh" />
        </Button>
        <Button
          aria-label="Open in Orgo"
          onClick={() => openExternalLink(orgoUrl(machine))}
          size="icon-xs"
          variant="ghost"
        >
          <Codicon name="link-external" />
        </Button>
      </div>
      <div className="relative min-h-0 flex-1 bg-black">
        {mac && (
          <svg aria-hidden="true" className="absolute" height="0" width="0">
            <defs>
              {/* Apple Screen Sharing delivers BGR to noVNC. Swap once at composition, never on API stills. */}
              <filter colorInterpolationFilters="sRGB" height="100%" id={filterId} width="100%" x="0" y="0">
                <feColorMatrix type="matrix" values="0 0 1 0 0 0 1 0 0 0 1 0 0 0 0 0 0 0 1 0" />
              </filter>
            </defs>
          </svg>
        )}
        <div
          className="absolute inset-0 overflow-hidden"
          key={attempt}
          ref={host}
          style={mac ? { filter: `url(#${filterId})` } : undefined}
        />
        {state === 'loading' && <ScreenLoader />}
        {state === 'failed' && (
          <div
            className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-(--ui-bg-chrome) text-sm"
            role="alert"
          >
            Couldn’t connect. Check that this computer is running.
            <Button onClick={() => retry(n => n + 1)} size="sm" variant="secondary">
              Try again
            </Button>
          </div>
        )}
      </div>
    </div>
  )
}
