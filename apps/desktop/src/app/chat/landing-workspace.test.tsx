// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { TooltipProvider } from '@/components/ui/tooltip'
import { $newChatLandingShown } from '@/store/new-chat-landing'

import { LandingWorkspace } from './landing-workspace'

const noop = async () => undefined

function renderLanding(cwd: string) {
  return render(
    <TooltipProvider>
      <LandingWorkspace cwd={cwd} landing={{ above: null }} onChangeCwd={noop} />
    </TooltipProvider>
  )
}

afterEach(() => {
  cleanup()
})

describe('a new chat’s landing (after T3 Code)', () => {
  it('asks what to work on and offers a project when there is none', () => {
    renderLanding('')

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('What should we work on?')
    expect(screen.getByRole('button', { name: 'No project' })).toBeTruthy()
    expect(screen.queryByText('or start without a project')).toBeNull()
  })

  it('names the project in the question, with a way out of it', () => {
    renderLanding('/Users/me/code/acme-web')

    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('What should we build in acme-web?')
    expect(screen.getByRole('button', { name: 'acme-web' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'or start without a project' })).toBeTruthy()
  })

  it('tells the status bar it owns the workspace only while it is shown', () => {
    const view = renderLanding('')

    expect($newChatLandingShown.get()).toBe(true)

    view.unmount()
    expect($newChatLandingShown.get()).toBe(false)
  })

  it('renders nothing off the landing', () => {
    const { container } = render(<LandingWorkspace cwd="/x/y" landing={undefined} onChangeCwd={noop} />)

    expect(container.innerHTML).toBe('')
    expect($newChatLandingShown.get()).toBe(false)
  })
})
