// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { onComposerInsertRequest, onComposerSubmitRequest } from '@/app/chat/composer/focus'

import { DetectedPlanBar, PlanCard } from './plan-card'

let composerSurface: HTMLDivElement | null = null

beforeEach(() => {
  const doc = globalThis.document
  composerSurface = doc.createElement('div')
  composerSurface.dataset.composerTarget = 'main'
  composerSurface.dataset.composerSurfaceId = 'test-surface-1'
  doc.body.appendChild(composerSurface)
})

afterEach(() => {
  cleanup()
  composerSurface?.remove()
  composerSurface = null
})

const LONG_PLAN = [
  '# Migrate Auth Tokens',
  '',
  ...Array.from({ length: 24 }, (_, i) => `${i + 1}. Complete step ${i + 1} with full verification and tests.`)
].join('\n')

describe('PlanCard', () => {
  it('renders title, badge, collapse toggle for long plans, and Implement / Revise buttons', async () => {
    const submitted: string[] = []
    const inserted: string[] = []
    const offSubmit = onComposerSubmitRequest(req => {
      submitted.push(req.text)
    })
    const offInsert = onComposerInsertRequest(req => {
      inserted.push(req.text)
    })

    const { container } = render(
      <PlanCard actionableOverride markdown={LONG_PLAN} renderBody={text => <pre>{text}</pre>} />
    )

    expect(screen.getByText('Migrate Auth Tokens')).toBeTruthy()
    expect(container.querySelector('.plan-card-body')?.getAttribute('data-collapsed')).toBe('true')

    fireEvent.click(screen.getByRole('button', { name: 'Expand plan' }))
    expect(container.querySelector('.plan-card-body')?.getAttribute('data-collapsed')).toBeNull()
    expect(screen.getByRole('button', { name: 'Collapse plan' })).toBeTruthy()

    fireEvent.click(screen.getByRole('button', { name: 'Revise…' }))
    await waitFor(() => expect(inserted).toEqual(['Revise the plan:']))

    fireEvent.click(screen.getByRole('button', { name: 'Implement plan' }))
    expect(submitted).toEqual(['Go ahead and implement this plan.'])
    expect(screen.getByRole('button', { name: 'Implementing…' })).toBeTruthy()

    offSubmit()
    offInsert()
  })

  it('hides action buttons when not actionable', () => {
    const { container } = render(
      <PlanCard actionableOverride={false} markdown={'# Quick Plan\n1. Do it'} renderBody={text => <p>{text}</p>} />
    )

    expect(container.querySelector('[data-slot="aui_plan-actions"]')).toBeNull()
  })
})

describe('DetectedPlanBar', () => {
  it('saves via native saveTextFileAs when available and implements on click', async () => {
    const saveTextFileAs = vi.fn(async () => ({ path: '/repo/rollout-plan.md', saved: true }))
    const original = window.hermesDesktop
    window.hermesDesktop = { ...original, saveTextFileAs } as never

    const submitted: string[] = []
    const offSubmit = onComposerSubmitRequest(req => {
      submitted.push(req.text)
    })

    render(<DetectedPlanBar markdown={'# Rollout Plan\n1. Step 1\n2. Step 2\n3. Step 3'} />)

    fireEvent.click(screen.getByRole('button', { name: 'Save .md' }))
    await waitFor(() =>
      expect(saveTextFileAs).toHaveBeenCalledWith(
        expect.objectContaining({ defaultPath: 'rollout-plan.md', title: 'Save plan' })
      )
    )

    fireEvent.click(screen.getByRole('button', { name: 'Implement plan' }))
    expect(submitted).toEqual(['Go ahead and implement this plan.'])

    offSubmit()
    window.hermesDesktop = original
  })
})
