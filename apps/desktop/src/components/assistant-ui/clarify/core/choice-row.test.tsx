// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { ChoiceLabel, parseChoiceDisplay } from './choice-row'

afterEach(() => {
  cleanup()
})

describe('parseChoiceDisplay', () => {
  it('splits single-line em-dash options into title + description and preserves (Recommended)', () => {
    expect(parseChoiceDisplay('PostgreSQL — Full ACID support and native JSONB (Recommended)')).toEqual({
      description: 'Full ACID support and native JSONB',
      preview: null,
      recommended: true,
      title: 'PostgreSQL'
    })
  })

  it('extracts multi-line description and fenced monospace preview blocks', () => {
    const raw = ['Compact layout', 'Single row above composer', '```txt', '[+12 -4] [PR #8]', '```'].join('\n')

    expect(parseChoiceDisplay(raw)).toEqual({
      description: 'Single row above composer',
      preview: '[+12 -4] [PR #8]',
      recommended: false,
      title: 'Compact layout'
    })
  })

  it('treats plain choices without separators as title-only', () => {
    expect(parseChoiceDisplay('Keep defaults')).toEqual({
      description: null,
      preview: null,
      recommended: false,
      title: 'Keep defaults'
    })
  })
})

describe('ChoiceLabel', () => {
  it('renders title, recommended tag, muted description, and monospace preview', () => {
    const raw = ['Option A', 'Fast path', '```sh', 'pnpm test', '``` (Recommended)'].join('\n')
    const { container } = render(<ChoiceLabel choice={raw} />)

    expect(screen.getByText('Option A')).toBeTruthy()
    expect(screen.getByText('(Recommended)')).toBeTruthy()
    expect(container.querySelector('[data-clarify-choice-desc]')?.textContent).toBe('Fast path')
    expect(container.querySelector('[data-clarify-choice-preview]')?.textContent).toBe('pnpm test')
  })
})
