import { useRef, useState } from 'react'

import { Button } from '@/components/ui/button'
import { Codicon } from '@/components/ui/codicon'
import { ErrorBanner } from '@/components/ui/error-state'
import { Input } from '@/components/ui/input'
import { cloudRequest } from '@/store/cloud-workspace'

import { useCloudCopy } from './copy'
import type { CloudProps } from './use-cloud-read'

export function CloudPreview({ sessionId }: CloudProps) {
  const { port: label, t } = useCloudCopy()
  const field = useRef<HTMLInputElement>(null)
  const [value, setValue] = useState('3000')
  const [state, setState] = useState<'busy' | 'done' | 'failed' | null>(null)
  // Never fall back to openExternal: its copy-on-failure dialog can expose the signed URL.
  const open = window.hermesDesktop?.openCloudPreview
  const port = Number(value)
  const valid = /^\d{4,5}$/.test(value) && port >= 1024 && port <= 65535

  async function preview() {
    if (!open || !valid || state === 'busy') {
      return
    }
    setState('busy')
    try {
      const { url } = await cloudRequest(sessionId, { action: 'preview', port })
      if (!field.current?.isConnected || field.current.ownerDocument.visibilityState !== 'visible') {
        setState(null)
        return
      }
      const target = url && new URL(url)
      if (!target || target.protocol !== 'https:' || target.username || target.password) {
        setState('failed')
        return
      }
      await open(url)
      setState('done')
    } catch {
      // Even the thrown error can contain the full capability URL.
      setState('failed')
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <label className="flex items-center gap-2">
        {label}
        <Input
          aria-invalid={!valid}
          className="w-24"
          disabled={state === 'busy'}
          inputMode="numeric"
          onChange={event => {
            setValue(event.target.value)
            setState(null)
          }}
          ref={field}
          size="sm"
          value={value}
        />
      </label>
      <Button
        disabled={!valid || !open}
        loading={state === 'busy'}
        onClick={() => void preview()}
        size="sm"
        type="button"
        variant="secondary"
      >
        <Codicon name={state === 'done' ? 'check' : 'link-external'} />
        {t.preview.openPreview}
      </Button>
      {(!open || state === 'failed') && <ErrorBanner>{t.preview.unavailable}</ErrorBanner>}
    </div>
  )
}
