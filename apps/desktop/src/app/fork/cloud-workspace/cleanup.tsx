import { useState } from 'react'

import { Button } from '@/components/ui/button'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { ErrorBanner } from '@/components/ui/error-state'
import { cloudRequest } from '@/store/cloud-workspace'

import type { CloudProps, CloudResult } from './use-cloud-read'

export function CloudCleanup({ onRetired, sessionId }: CloudProps & { onRetired: () => void }) {
  const [proof, setProof] = useState<CloudResult | null>(null)
  const [checking, setChecking] = useState(false)
  const [failure, setFailure] = useState<'failed' | 'unsupported' | null>(null)

  async function check() {
    setFailure(null)
    setChecking(true)
    try {
      const result = await cloudRequest(sessionId, { action: 'check_cleanup' })
      if (result.status === 'retirement_unavailable') {
        setFailure('unsupported')
        return
      }
      if (result.status !== 'recoverable' || !result.sandbox_id || !result.revision || !result.branch) {
        throw new Error('No proof of a merged checkout')
      }
      setProof(result)
    } catch {
      setFailure('failed')
    } finally {
      setChecking(false)
    }
  }

  async function retire() {
    if (!proof) {
      return
    }
    try {
      const result = await cloudRequest(sessionId, {
        action: 'retire',
        revision: proof.revision,
        sandbox_id: proof.sandbox_id
      })
      if (result.status !== 'retired') {
        throw new Error('Not confirmed')
      }
      onRetired()
    } catch {
      setProof(null)
      setFailure('failed')
    }
  }

  if (failure === 'unsupported') {
    return (
      <p className="text-xs text-muted-foreground">
        This provider cannot verify the paused disk. Hermes won’t delete it. Paused storage may still incur charges.
      </p>
    )
  }

  return (
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
      <Button loading={checking} onClick={() => void check()} size="sm" type="button" variant="ghost">
        Check merged work
      </Button>
      <span>For settled chats. Checking pauses the sandbox before verifying the disk.</span>
      {failure && (
        <ErrorBanner>
          Cleanup not confirmed. Check the sandbox status, pending work and merged PR before retrying.
        </ErrorBanner>
      )}
      <ConfirmDialog
        confirmLabel="Delete sandbox"
        description="This permanently deletes the entire disk, including ignored files, stashes and other branches. Only the merged checkout below was verified. This chat will no longer run commands."
        destructive
        onClose={() => setProof(null)}
        onConfirm={retire}
        open={!!proof}
        title="Delete this sandbox?"
      >
        <bdi className="break-all font-mono text-xs" dir="ltr">
          {proof?.branch} · {proof?.revision}
        </bdi>
      </ConfirmDialog>
    </div>
  )
}
