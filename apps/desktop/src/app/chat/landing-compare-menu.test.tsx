// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { TooltipProvider } from '@/components/ui/tooltip'
import { $comparePick, compareExtrasFor } from '@/store/compare-models'
import { $freshDraftKey } from '@/store/composer'
import { $currentModel, $currentProvider } from '@/store/session'

const catalog = {
  providers: [
    { models: ['claude-sonnet-4.5', 'claude-opus-4.5'], name: 'Anthropic', slug: 'anthropic' },
    { models: ['gpt-5.2', 'o4-mini'], name: 'OpenAI', slug: 'openai' },
    { authenticated: false, models: ['gemini-3-pro'], name: 'Google', slug: 'google' }
  ]
}

vi.mock('@/lib/model-options', async importOriginal => ({
  ...(await importOriginal<object>()),
  requestModelOptions: async () => catalog
}))

const { compareModelGroups, LandingCompareMenu } = await import('./landing-compare-menu')

const CURRENT = { model: 'claude-sonnet-4.5', provider: 'anthropic' }

function renderMenu() {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <LandingCompareMenu profile="default" />
      </TooltipProvider>
    </QueryClientProvider>
  )
}

const draftExtras = () => compareExtrasFor($comparePick.get(), $freshDraftKey.get()).map(entry => entry.model)

describe('compare pill on a new chat landing', () => {
  beforeEach(() => {
    $comparePick.set(null)
    $currentModel.set(CURRENT.model)
    $currentProvider.set(CURRENT.provider)
  })

  afterEach(() => cleanup())

  it('lists signed-in models other than the current one, narrowed by search', () => {
    const groups = compareModelGroups(catalog, CURRENT, '')

    expect(groups.map(group => [group.name, group.models.map(entry => entry.model)])).toEqual([
      ['Anthropic', ['claude-opus-4.5']],
      ['OpenAI', ['gpt-5.2', 'o4-mini']]
    ])
    expect(compareModelGroups(catalog, CURRENT, 'openai mini')).toEqual([])
    expect(compareModelGroups(catalog, CURRENT, 'mini')[0].models).toEqual([{ model: 'o4-mini', provider: 'openai' }])
  })

  it('picks extra models with the current one fixed, and says how many', async () => {
    renderMenu()
    const trigger = screen.getByRole('button', { name: 'Compare models' })

    expect(trigger.textContent).toBe('')

    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' })
    const current = await screen.findByRole('menuitemcheckbox', { name: /current/ })

    expect(current.getAttribute('aria-checked')).toBe('true')
    expect(current.hasAttribute('data-disabled')).toBe(true)

    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: /GPT-5\.2/ }))
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /o4/i }))

    expect(draftExtras()).toEqual(['gpt-5.2', 'o4-mini'])
    // The open menu hides the rest of the page from assistive tech, the pill included.
    expect(screen.getByRole('button', { hidden: true, name: '3 models' }).textContent).toBe('3 models')
  })
})
