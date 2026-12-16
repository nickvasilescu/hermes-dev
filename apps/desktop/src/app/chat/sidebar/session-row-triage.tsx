import { useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip'
import type { SessionInfo } from '@/hermes'
import { Check, Clock, CornerDownRight } from '@/lib/icons'
import { INDEFINITE_SNOOZE_UNTIL, type SessionTriageState, snoozePresets } from '@/store/session-triage'

import { formatWake, formatWakeTime, useSessionTriageCopy } from './session-triage-copy'

/** What a list hands its rows to Settle / Snooze them. Owned by the sidebar hook. */
export interface SessionTriageControls {
  stateOf: (row: SessionInfo) => SessionTriageState
  snoozedUntilOf: (row: SessionInfo) => number | undefined
  settle: (row: SessionInfo) => void
  unsettle: (row: SessionInfo) => void
  snooze: (row: SessionInfo, until: number) => void
  unsnooze: (row: SessionInfo) => void
}

/**
 * T3-style hover actions: Snooze (clock → presets) and Settle (✓). They sit beside the row's ⋯
 * and take the age label's place on hover, keyboard focus or an open menu, exactly as ⋯ does,
 * so the row never changes height or shifts.
 */
export function SessionRowTriage({
  controls,
  row,
  title
}: {
  controls?: SessionTriageControls
  row: SessionInfo
  title: string
}) {
  return controls ? <TriageActions controls={controls} row={row} title={title} /> : null
}

function TriageActions({ controls, row, title }: { controls: SessionTriageControls; row: SessionInfo; title: string }) {
  const copy = useSessionTriageCopy()
  const state = controls.stateOf(row)
  const snoozedUntil = controls.snoozedUntilOf(row)

  return (
    <div
      className="portal-row-triage"
      data-slot="session-row-triage"
      data-triage-state={state ?? undefined}
      onClick={event => event.stopPropagation()}
    >
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger asChild>
            <DropdownMenuTrigger asChild>
              <Button
                aria-label={`${copy.snooze}: ${title}`}
                className="portal-row-triage-button"
                data-active={state === 'snoozed' || undefined}
                size="icon-xs"
                variant="ghost"
              >
                <Clock aria-hidden />
              </Button>
            </DropdownMenuTrigger>
          </TooltipTrigger>
          <TooltipContent>
            {state === 'snoozed' && snoozedUntil !== undefined && snoozedUntil !== INDEFINITE_SNOOZE_UNTIL
              ? copy.wakesAt(formatWake(snoozedUntil, Date.now()))
              : copy.snooze}
          </TooltipContent>
        </Tooltip>
        {/* React bubbles portal events to the row's ancestors: keep menu clicks from reaching them. */}
        <DropdownMenuContent
          align="end"
          className="portal-snooze-menu"
          onClick={event => event.stopPropagation()}
          onCloseAutoFocus={event => event.preventDefault()}
          onPointerDown={event => event.stopPropagation()}
        >
          <SnoozeMenuItems controls={controls} row={row} snoozed={state === 'snoozed'} />
        </DropdownMenuContent>
      </DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <Button
            aria-label={`${state === 'settled' ? copy.unsettle : copy.settle}: ${title}`}
            aria-pressed={state === 'settled'}
            className="portal-row-triage-button portal-row-settle"
            onClick={event => {
              event.stopPropagation()

              if (state === 'settled') {
                controls.unsettle(row)
              } else {
                controls.settle(row)
              }
            }}
            size="icon-xs"
            variant="ghost"
          >
            {state === 'settled' ? <CornerDownRight aria-hidden /> : <Check aria-hidden />}
          </Button>
        </TooltipTrigger>
        <TooltipContent>{state === 'settled' ? copy.unsettle : copy.settle}</TooltipContent>
      </Tooltip>
    </div>
  )
}

/** The snooze menu body. Radix mounts menu content only while open, so the presets, their wake
 *  labels and the menu's "now" are computed on open instead of on every sidebar row render. */
function SnoozeMenuItems({
  controls,
  row,
  snoozed
}: {
  controls: SessionTriageControls
  row: SessionInfo
  snoozed: boolean
}) {
  const copy = useSessionTriageCopy()
  const [menuNow] = useState(() => Date.now())

  return (
    <>
      <DropdownMenuLabel>{copy.snoozeUntil}</DropdownMenuLabel>
      {snoozePresets(menuNow).map(preset => (
        <DropdownMenuItem key={preset.id} onSelect={() => controls.snooze(row, preset.until)}>
          {copy.presets[preset.id as keyof typeof copy.presets]}
          <DropdownMenuShortcut>
            {preset.id === 'tomorrow' ? formatWakeTime(preset.until) : formatWake(preset.until, menuNow)}
          </DropdownMenuShortcut>
        </DropdownMenuItem>
      ))}
      <DropdownMenuItem onSelect={() => controls.snooze(row, INDEFINITE_SNOOZE_UNTIL)}>
        {copy.indefinite}
      </DropdownMenuItem>
      {snoozed && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => controls.unsnooze(row)}>{copy.unsnooze}</DropdownMenuItem>
        </>
      )}
    </>
  )
}
