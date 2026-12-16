import { skipToken, useQuery } from '@tanstack/react-query'
import { useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { releaseTypingFocus } from '@/components/ui/keyboard-first'
import type { HermesGateway } from '@/hermes'
import { useI18n } from '@/i18n'
import { ChevronDown } from '@/lib/icons'
import { queryClient } from '@/lib/query-client'
import { harnessKey, readHarness } from '@/store/chat-harness'
import { notifyError } from '@/store/notifications'

import type { ChatBarProps } from './types'

interface HarnessPillProps extends Pick<ChatBarProps, 'busy' | 'disabled' | 'onSubmit'> {
  gateway?: HermesGateway
  sessionId: string | null
}

export function HarnessPill(props: HarnessPillProps) {
  return props.gateway ? <HarnessMenu {...props} gateway={props.gateway} /> : null
}

function HarnessMenu({ busy, disabled, gateway, onSubmit, sessionId }: HarnessPillProps & { gateway: HermesGateway }) {
  const { t } = useI18n()
  const c = t.composer
  const [switching, setSwitching] = useState(false)
  const status = useQuery(
    {
      queryKey: sessionId ? harnessKey(sessionId) : ['chat-harness', null],
      queryFn: sessionId ? ({ signal }) => readHarness(gateway, sessionId, signal) : skipToken,
      enabled: Boolean(sessionId) && !disabled,
      staleTime: 0,
      retry: false
    },
    queryClient
  )
  const current = sessionId ? status.data : 'Hermes'
  const locked = disabled || busy || switching || status.isFetching

  async function select(next: string) {
    if (locked || next === current) {
      return
    }

    setSwitching(true)
    try {
      // Follow the composer's own slash dispatcher (including draft creation and tile routing).
      // This control never consumes the editor's text or attachments.
      await onSubmit(next === 'Pi' ? '/pi' : '/hermes', { attachments: [], sessionId })
    } catch (error) {
      notifyError(error, c.harness)
    } finally {
      setSwitching(false)
    }
  }

  return (
    <DropdownMenu
      modal={false}
      onOpenChange={open => {
        if (!open) {
          releaseTypingFocus()
        }
      }}
    >
      <DropdownMenuTrigger asChild>
        <Button
          aria-label={`${c.harness}: ${current ?? (status.error ? t.common.failed : t.common.loading)}`}
          className="h-(--composer-control-size) shrink-0 gap-1 rounded-md px-2 text-xs font-normal text-(--ui-text-tertiary) hover:bg-(--chrome-action-hover) hover:text-foreground"
          data-slot="harness-pill"
          disabled={locked}
          type="button"
          variant="ghost"
        >
          <span>{current ?? (status.error ? c.harness : '…')}</span>
          <ChevronDown className="portal-composer-pill-caret size-2.5 shrink-0 opacity-50" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-64" side="top" sideOffset={8}>
        {status.error && (
          <div className="px-2 py-1 text-xs text-destructive" role="alert">
            {status.error.message}
          </div>
        )}
        <DropdownMenuRadioGroup onValueChange={next => void select(next)} value={current}>
          <DropdownMenuRadioItem disabled={locked} value="Hermes">
            Hermes
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem disabled={locked} value="Pi">
            <span className="flex flex-col gap-1">
              <span>{c.piFast}</span>
              <span className="text-xs whitespace-normal text-muted-foreground">{c.piHint}</span>
            </span>
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
