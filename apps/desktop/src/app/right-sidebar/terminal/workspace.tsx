import { useStore } from '@nanostores/react'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'

import { $backgroundStatusBySession } from '@/store/composer-status'

import { seedAgentTerminalCommand, syncAgentTerminalSnapshot } from './agent-terminal-stream'
import { setActiveTerminalId } from './buffer'
import { AgentTerminalInstance, TerminalInstance } from './instance'
import { $activeTerminalId, $terminals, ensureAgentTerminal } from './terminals'

interface TerminalWorkspaceProps {
  onAddSelectionToChat: (text: string, label?: string) => void
  suspended?: boolean
}

/** The persistent-overlay layer: the stack of live xterm instances (only these
 *  must stay in the fixed overlay, for the WebGL host). Mount/visibility is owned
 *  by PersistentTerminal (latched so shells survive hiding); the tab rail and
 *  new-terminal control live in the pane DOM — see TerminalPaneChrome. */
export function TerminalWorkspace({ onAddSelectionToChat, suspended = false }: TerminalWorkspaceProps) {
  const boot = (window as Window & { __TERMINAL_BOOT__?: Record<string, number> }).__TERMINAL_BOOT__

  if (boot && boot.workspace === undefined) {
    boot.workspace = performance.now()
  }

  const terminals = useStore($terminals)
  const activeId = useStore($activeTerminalId)
  const background = useStore($backgroundStatusBySession)
  // Let the visible shell paint before starting sibling xterms.
  const [restMounted, setRestMounted] = useState(false)
  const initialId = useRef((terminals.find(term => term.id === activeId) ?? terminals[0])?.id)

  useEffect(() => {
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => setRestMounted(true))
    })

    return () => cancelAnimationFrame(frame)
  }, [])

  // Park local PTYs without exposing a hidden shell to read_terminal or keyboard shortcuts.
  const interactiveId = suspended ? null : activeId
  useLayoutEffect(() => {
    setActiveTerminalId(interactiveId)

    return () => setActiveTerminalId(null)
  }, [interactiveId])

  // Surface the agent's background processes as read-only tabs (once each).
  // Live chunks stream via agent.terminal.output; the process-list snapshot also
  // seeds/falls back so the tab never stays blank if the stream races startup.
  useEffect(() => {
    for (const list of Object.values(background)) {
      for (const item of list) {
        ensureAgentTerminal(item.id, item.title)
        seedAgentTerminalCommand(item.id, item.title)
        syncAgentTerminalSnapshot(item.id, item.output ?? '')
      }
    }
  }, [background])

  const first = terminals.find(term => term.id === activeId) ?? terminals[0]

  useEffect(() => {
    if (first && first.id !== initialId.current) {
      setRestMounted(true)
    }
  }, [first])

  // A selection change before the deferred mount must not unmount a live shell.
  const shown = restMounted || !first || first.id !== initialId.current ? terminals : [first]

  return (
    <>
      {shown.map(term =>
        term.kind === 'agent' ? (
          <AgentTerminalInstance active={term.id === interactiveId} id={term.id} key={term.id} procId={term.procId!} />
        ) : (
          <TerminalInstance
            active={term.id === interactiveId}
            cwd={term.cwd}
            id={term.id}
            key={term.id}
            onAddSelectionToChat={onAddSelectionToChat}
            restoreCwd={term.restoreCwd}
            reviveBuffer={term.reviveBuffer}
          />
        )
      )}
    </>
  )
}
