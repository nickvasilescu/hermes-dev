import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { HashRouter, Link } from 'react-router'
import { afterEach, expect, it, vi } from 'vitest'

import { ReviewPaneContent } from '@/app/contrib/panes'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { createClientSessionState } from '@/lib/chat-runtime'
import { $cloudBindings, recordCloudBinding } from '@/store/cloud-bindings'
import { $reviewOpen, $reviewScopeCwd, closeReview, openReview, stageReviewFile } from '@/store/review'
import { $activeSessionId, $currentCwd, $selectedStoredSessionId } from '@/store/session'
import { $sessionStates } from '@/store/session-states'

import { PortalPanelAddToolMenu } from './portal-tab-overflow'

const original = window.hermesDesktop
const originalUrl = window.location.href

afterEach(() => {
  cleanup()
  closeReview()
  window.history.replaceState(null, '', originalUrl)
  window.hermesDesktop = original
  $cloudBindings.set(new Map())
  $activeSessionId.set(null)
  $selectedStoredSessionId.set(null)
  $sessionStates.set({})
  $currentCwd.set('')
})

it('Portal + → Review opens Cloud without host Git, then stages only the newly focused Local checkout', async () => {
  const list = vi.fn(async () => ({ files: [{ added: 1, path: 'edit.ts', removed: 0, staged: false, status: 'M' }] }))
  const shipInfo = vi.fn(async () => ({ ghReady: false, pr: null }))
  const stage = vi.fn(async () => undefined)
  window.hermesDesktop = { ...original, git: { review: { list, shipInfo, stage } } } as never
  $currentCwd.set('/project-a')
  $sessionStates.set({
    remote: { ...createClientSessionState('cloud-tip'), cwd: '/project-a' },
    local: { ...createClientSessionState('local-tip'), cwd: '/project-b' }
  })
  recordCloudBinding({
    session_id: 'remote',
    info: { launch_request: { execution_target: 'sandbox' }, terminal_backend: 'sandbox' }
  })
  recordCloudBinding({ session_id: 'local', info: { terminal_backend: 'local' } })
  $selectedStoredSessionId.set('cloud-tip')
  $activeSessionId.set('remote')
  render(
    <RootTooltipProvider>
      <PortalPanelAddToolMenu groupId="tools" shownPanes={[]} />
      <ReviewPaneContent />
    </RootTooltipProvider>
  )

  fireEvent.keyDown(screen.getByRole('button', { name: 'Open in this panel' }), { key: 'Enter' })
  await act(async () => {
    fireEvent.click(screen.getByRole('menuitem', { name: 'Review' }))
  })
  expect($reviewOpen.get()).toBe(true)
  expect(screen.getByRole('button', { name: 'Review changes' })).toBeTruthy()
  expect(list).not.toHaveBeenCalled()
  expect(shipInfo).not.toHaveBeenCalled()
  expect($reviewScopeCwd.get()).toBeNull()

  // The main cwd can still describe the previous chat while the new runtime is already bound.
  act(() => {
    $selectedStoredSessionId.set('local-tip')
    $activeSessionId.set('local')
  })
  await waitFor(() => expect((screen.getByLabelText('Stage all') as HTMLButtonElement).disabled).toBe(false))
  await act(async () => {
    fireEvent.click(screen.getByLabelText('Stage all'))
  })
  expect(stage).toHaveBeenCalledExactlyOnceWith('/project-b', null)
  expect(list).toHaveBeenCalledWith('/project-b', 'uncommitted', null)
  expect(shipInfo).toHaveBeenCalledWith('/project-b')
  expect(list).not.toHaveBeenCalledWith('/project-a', 'uncommitted', null)
  expect(shipInfo).not.toHaveBeenCalledWith('/project-a')
})

it('drops a Local pin when the route changes before the selected chat and runtime', async () => {
  const list = vi.fn(async () => ({ files: [] }))
  const shipInfo = vi.fn(async () => ({ ghReady: false, pr: null }))
  const stage = vi.fn(async () => undefined)
  window.hermesDesktop = { ...original, git: { review: { list, shipInfo, stage } } } as never
  window.history.replaceState(null, '', '#/local-tip')
  $sessionStates.set({ local: { ...createClientSessionState('local-tip'), cwd: '/project-b' } })
  recordCloudBinding({ session_id: 'local', info: { terminal_backend: 'local' } })
  $selectedStoredSessionId.set('local-tip')
  $activeSessionId.set('local')
  openReview('/project-b')
  render(
    <RootTooltipProvider>
      <HashRouter useTransitions={false}>
        <Link to="/cloud-tip">Cloud</Link>
        <ReviewPaneContent />
      </HashRouter>
    </RootTooltipProvider>
  )
  expect($reviewScopeCwd.get()).toBe('/project-b')
  await act(async () => {
    fireEvent.click(screen.getByText('Cloud'))
    await stageReviewFile(null)
  })
  expect($reviewScopeCwd.get()).toBeNull()
  expect(stage).not.toHaveBeenCalled()
  expect(list).toHaveBeenCalledTimes(1)
  expect(shipInfo).toHaveBeenCalledTimes(1)
})
