import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { cloudRequest } from '@/store/cloud-workspace'

import { useCloudCopy } from './copy'
import type { CloudProps, CloudResult } from './use-cloud-read'

interface ShipProps extends CloudProps {
  review: CloudResult
  consumed: (url: string | null) => void
}

export function CloudShip({ consumed, review, sessionId }: ShipProps) {
  const { confirm, description, prTitle, ship } = useCloudCopy()
  const [title, setTitle] = useState('')
  const [confirming, setConfirming] = useState(false)
  const { repository, branch, base, revision } = review

  if (!repository || !branch || !revision || !review.text?.trim() || review.truncated) {
    return null
  }

  async function publish() {
    // The gateway compares this exact revision again before writing. A rejection (including
    // a timeout after a partial push) must not leave a live button that can replay the token.
    try {
      const result = await cloudRequest(sessionId, { action: 'ship', revision, title: title.trim() })
      const url = new URL(result.url ?? '')
      consumed(url.protocol === 'https:' && !url.username && !url.password ? url.href : null)
    } catch {
      consumed(null)
    }
  }

  return (
    <div className="flex shrink-0 items-center gap-2">
      <Input
        aria-label={prTitle}
        onChange={event => setTitle(event.target.value)}
        placeholder={prTitle}
        size="sm"
        value={title}
      />
      <Button disabled={!title.trim()} onClick={() => setConfirming(true)} size="sm" type="button">
        {ship}
      </Button>
      <ConfirmDialog
        confirmLabel={confirm}
        description={description}
        onClose={() => setConfirming(false)}
        onConfirm={publish}
        open={confirming}
        title={confirm}
      >
        <div className="grid gap-1 break-all text-sm">
          <bdi>{title.trim()}</bdi>
          <bdi className="font-mono text-xs text-muted-foreground" dir="ltr">
            {repository} · {branch}
            {base ? ` → ${base}` : ''}
          </bdi>
        </div>
      </ConfirmDialog>
    </div>
  )
}
