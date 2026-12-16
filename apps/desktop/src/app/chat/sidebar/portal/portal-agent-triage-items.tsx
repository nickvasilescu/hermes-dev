import { useState } from 'react'

import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Tip } from '@/components/ui/tooltip'
import { Check, Clock, Eye } from '@/lib/icons'
import type { AgentSurfacePolicy } from '@/store/agent-triage'
import { INDEFINITE_SNOOZE_UNTIL, snoozePresets } from '@/store/session-triage'

import { formatWake, SESSION_TRIAGE_COPY } from '../session-triage-copy'

import type { AgentMenuKit } from './portal-bot-agent-items'
import type { AgentTriageMenu } from './use-quiet-agents'

const POLICIES: Array<{ id: AgentSurfacePolicy; label: string; hint: string }> = [
  { id: 'needs-me', label: 'It needs me', hint: 'Questions, approvals, failures' },
  { id: 'finishes', label: '…or finishes', hint: 'Finished results too' },
  { id: 'always', label: 'Always show it', hint: 'Never folds into the quiet line' }
]

/** Agent Settle / Snooze / "surface when" rows for the agent's ⋮ and right-click menus. */
export function AgentTriageItems({ kit, triage }: { kit: AgentMenuKit; triage: AgentTriageMenu }) {
  const [now] = useState(Date.now)
  const copy = SESSION_TRIAGE_COPY
  const quietByHand = triage.reason === 'settled' || triage.reason === 'snoozed'

  return (
    <>
      <kit.Separator />
      {quietByHand ? (
        <kit.Item onSelect={triage.onWake}>
          <Eye aria-hidden />
          Wake agent
        </kit.Item>
      ) : (
        <kit.Item onSelect={triage.onSettle}>
          <Check aria-hidden />
          Settle agent
        </kit.Item>
      )}
      <kit.Sub>
        <kit.SubTrigger>
          <Clock aria-hidden />
          Snooze agent
        </kit.SubTrigger>
        <kit.SubContent>
          {snoozePresets(now).map(preset => (
            <kit.Item key={preset.id} onSelect={() => triage.onSnooze(preset.until)}>
              <span className="flex-1">{copy.presets[preset.id as keyof typeof copy.presets]}</span>
              <span className="pl-4 text-muted-foreground">{formatWake(preset.until, now)}</span>
            </kit.Item>
          ))}
          <kit.Item onSelect={() => triage.onSnooze(INDEFINITE_SNOOZE_UNTIL)}>{copy.indefinite}</kit.Item>
        </kit.SubContent>
      </kit.Sub>
      <kit.Sub>
        <kit.SubTrigger>
          <Eye aria-hidden />
          Surface when…
        </kit.SubTrigger>
        <kit.SubContent>
          {POLICIES.map(policy => (
            <kit.CheckboxItem
              checked={triage.policy === policy.id}
              key={policy.id}
              onCheckedChange={() => triage.onPolicy(policy.id)}
            >
              <span className="flex flex-col">
                <span>{policy.label}</span>
                <span className="text-muted-foreground">{policy.hint}</span>
              </span>
            </kit.CheckboxItem>
          ))}
        </kit.SubContent>
      </kit.Sub>
    </>
  )
}

/**
 * T3-style hover actions on the agent card itself: Snooze (clock → presets) and Settle (✓), beside
 * the card's ⋮ and +, revealed on hover or focus like them.
 */
export function AgentHoverTriage({ label, triage }: { label: string; triage?: AgentTriageMenu }) {
  const [now, setNow] = useState(Date.now)
  const copy = SESSION_TRIAGE_COPY

  if (!triage) {
    return null
  }

  return (
    <>
      <DropdownMenu onOpenChange={open => open && setNow(Date.now())}>
        <Tip label="Snooze agent">
          <DropdownMenuTrigger asChild>
            <Button
              aria-label={`Snooze agent: ${label}`}
              className="portal-agent-triage"
              size="icon-xs"
              variant="ghost"
            >
              <Clock aria-hidden />
            </Button>
          </DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent
          align="end"
          onClick={event => event.stopPropagation()}
          onCloseAutoFocus={event => event.preventDefault()}
          onPointerDown={event => event.stopPropagation()}
        >
          <DropdownMenuLabel>Snooze agent until</DropdownMenuLabel>
          {snoozePresets(now).map(preset => (
            <DropdownMenuItem key={preset.id} onSelect={() => triage.onSnooze(preset.until)}>
              {copy.presets[preset.id as keyof typeof copy.presets]}
              <DropdownMenuShortcut>{formatWake(preset.until, now)}</DropdownMenuShortcut>
            </DropdownMenuItem>
          ))}
          <DropdownMenuItem onSelect={() => triage.onSnooze(INDEFINITE_SNOOZE_UNTIL)}>
            {copy.indefinite}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <Tip label="Settle agent: fold it away until it needs you">
        <Button
          aria-label={`Settle agent: ${label}`}
          className="portal-agent-triage"
          onClick={event => {
            event.stopPropagation()
            triage.onSettle()
          }}
          size="icon-xs"
          variant="ghost"
        >
          <Check aria-hidden />
        </Button>
      </Tip>
    </>
  )
}
