import { act, cleanup, render, screen } from '@testing-library/react'
import { atom } from 'nanostores'
import { MemoryRouter } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import { CanonicalDesktopProtocol } from '@/api/canonical-protocol'
import { ComposerStatusStack } from '@/app/chat/composer/status-stack'
import { PRIMARY_SESSION_VIEW, SessionViewProvider } from '@/app/chat/session-view'
import { FilesPane, ReviewPaneContent } from '@/app/contrib/panes'
import { HeaderShipControl } from '@/app/ship/ship-control'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import type { HermesShipStatus } from '@/global'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $cloudBindings } from '@/store/cloud-bindings'
import { $activeSessionId, $currentCwd, $selectedStoredSessionId } from '@/store/session'
import { $sessionStates } from '@/store/session-states'
import { $showComposerShipBar } from '@/store/ship-composer-bar'
import { $shipStatusByCwd } from '@/store/ship-status-cache'

vi.mock('@/app/right-sidebar', () => ({ RightSidebarPane: () => <div>Host files</div> }))
vi.mock('@/app/right-sidebar/review', () => ({ ReviewPane: () => <div>Host review</div> }))

const cwd = '/repo/.worktrees/feature'
const local = { ...createClientSessionState('local-tip'), cwd }
const remote = { ...createClientSessionState('cloud-tip'), cwd }
const protocol = new CanonicalDesktopProtocol()
const original = window.hermesDesktop

afterEach(() => {
  cleanup()
  window.hermesDesktop = original
  $showComposerShipBar.set(false)
  $shipStatusByCwd.set({})
  $cloudBindings.set(new Map())
  $activeSessionId.set(null)
  $selectedStoredSessionId.set(null)
  $sessionStates.set({})
  $currentCwd.set('')
})

function seedCheckout() {
  const status = vi.fn(async () => null)
  window.hermesDesktop = { ...original, git: { ship: { status } } } as never
  $currentCwd.set(cwd)
  $showComposerShipBar.set(true)
  $shipStatusByCwd.set({ [cwd]: { changed: 1, branch: 'feature', ghReady: true, hasOrigin: true } as HermesShipStatus })
  $sessionStates.set({ local, remote })
  protocol.result(
    'session.resume',
    {},
    { session_id: 'local', stored_session_id: 'local-tip', info: { terminal_backend: 'local' } }
  )

  return status
}

function attachCloud() {
  protocol.result(
    'session.resume',
    {},
    {
      session_id: 'remote',
      stored_session_id: 'cloud-tip',
      info: { launch_request: { execution_target: 'sandbox' }, terminal_backend: 'sandbox' }
    }
  )
}

it('withholds host panes and cached Ship across a stale runtime, a cold resume and a confirmed cloud receipt', () => {
  const status = seedCheckout()
  $activeSessionId.set('local')
  $selectedStoredSessionId.set('cloud-tip')
  const { container } = render(
    <MemoryRouter initialEntries={['/cloud-tip']}>
      <RootTooltipProvider>
        <HeaderShipControl />
        <FilesPane />
        <ReviewPaneContent />
      </RootTooltipProvider>
    </MemoryRouter>
  )
  expect(container.textContent).toBe('')
  act(() => $activeSessionId.set(null))
  expect(container.textContent).toBe('')
  act(() => $activeSessionId.set('remote'))
  // A cached runtime may already match the route before resume confirms its workspace.
  expect(container.textContent).toBe('')
  act(() => {
    protocol.result('session.activate', {}, { session_id: 'remote', stored_session_id: 'cloud-tip', info: {} })
  })
  expect(container.textContent).toBe('')
  act(() => {
    attachCloud()
  })
  expect(screen.getByRole('button', { name: 'Cloud workspace' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Browse files' })).toBeTruthy()
  expect(screen.getByRole('button', { name: 'Review changes' })).toBeTruthy()
  expect(status).not.toHaveBeenCalled()
})

it('gates the composer by its own tile, not the focused local checkout sharing its path', () => {
  const status = seedCheckout()
  $activeSessionId.set('local')
  $selectedStoredSessionId.set('local-tip')
  attachCloud()
  const stored = atom<null | string>('cloud-tip')
  const view = { ...PRIMARY_SESSION_VIEW, kind: 'tile' as const, $storedId: stored, $cwd: atom(cwd) }
  const stack = (runtime: null | string) => (
    <MemoryRouter initialEntries={['/local-tip']}>
      <RootTooltipProvider>
        <SessionViewProvider value={{ ...view, $runtimeId: atom(runtime) }}>
          <ComposerStatusStack queue={null} sessionId={runtime} />
        </SessionViewProvider>
      </RootTooltipProvider>
    </MemoryRouter>
  )
  const { container, rerender } = render(stack(null))
  const bar = () => container.querySelector('[data-slot="composer-ship-bar"]')
  expect(bar()).toBeNull()
  rerender(stack('remote'))
  expect(bar()).toBeNull()
  expect(status).not.toHaveBeenCalled()
  act(() => stored.set('local-tip'))
  rerender(stack('local'))
  expect(bar()).toBeTruthy()
  expect(status).toHaveBeenCalledWith(cwd)
})
