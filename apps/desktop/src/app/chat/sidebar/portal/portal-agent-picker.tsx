import { useStore } from '@nanostores/react'
import { atom } from 'nanostores'

import { AgentOrb } from '@/components/ui/agent-orb'
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from '@/components/ui/command'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import type { SessionInfo } from '@/hermes'
import { recordIaAction } from '@/store/ia-metrics'

import { rankNewSessionAgents, startSimplifiedAgentSession } from '../simplified-new-session-model'
import { agentKey, type SimplifiedAgent, useSimplifiedAgents } from '../use-simplified-agents'

/**
 * New chat in the Inbox view (after T3 Code): New chat asks who to talk to first, then opens the
 * chat. One palette, agents most-used first; type to filter, Enter or a click starts the chat.
 */
export const $agentPickerOpen = atom(false)

export function openAgentPicker() {
  $agentPickerOpen.set(true)
}

export function PortalAgentPicker({ sessions }: { sessions: SessionInfo[] }) {
  const open = useStore($agentPickerOpen)

  return (
    <Dialog onOpenChange={next => $agentPickerOpen.set(next)} open={open}>
      <DialogContent
        bodyClassName="p-0"
        className="portal-agent-picker max-w-md"
        data-slot="agent-picker"
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">New chat</DialogTitle>
        <DialogDescription className="sr-only">Pick the agent to talk to.</DialogDescription>
        {open && <AgentPickerList sessions={sessions} />}
      </DialogContent>
    </Dialog>
  )
}

function AgentPickerList({ sessions }: { sessions: SessionInfo[] }) {
  const { agents, owner } = useSimplifiedAgents([])
  const ranked = rankNewSessionAgents(agents, sessions, owner, '')

  const pick = (agent: SimplifiedAgent) => {
    recordIaAction('ia.new_session.specific')
    $agentPickerOpen.set(false)
    startSimplifiedAgentSession(agent)
  }

  return (
    <Command className="portal-agent-picker-command" loop>
      <CommandInput autoFocus placeholder="Who do you want to talk to?" />
      <CommandList className="portal-agent-picker-list">
        <CommandEmpty>No agent by that name.</CommandEmpty>
        <CommandGroup heading="New chat with">
          {ranked.map(agent => (
            <CommandItem
              className="portal-agent-picker-item"
              key={agentKey(agent)}
              onSelect={() => pick(agent)}
              value={`${agent.label} ${agent.profile} ${agent.gateway} ${agent.id}`}
            >
              <AgentOrb connectionId={agent.connectionId} profile={agent.profile} size={24} />
              <span className="portal-agent-picker-name">{agent.label}</span>
              <span className="portal-agent-picker-meta">{agent.gateway}</span>
            </CommandItem>
          ))}
        </CommandGroup>
      </CommandList>
    </Command>
  )
}
