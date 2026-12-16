// @vitest-environment jsdom
/**
 * The Overview pane's `overview.section` slot: every plugin section for the open agent, each one
 * isolated, and a section keeps its mounted state while the pane re-renders (a live screen must
 * not reconnect on every Overview update).
 */

import { render, screen } from '@testing-library/react'
import { useEffect } from 'react'
import { afterEach, describe, expect, it } from 'vitest'

import { registry } from '@/contrib'
import { OVERVIEW_SECTION_AREA, type OverviewSectionContribution } from '@/lib/overview-sections'

import { OverviewSectionsSlot } from './overview-sections-slot'

const disposers: (() => void)[] = []

function contribute(id: string, render: OverviewSectionContribution['render']) {
  disposers.push(registry.register({ area: OVERVIEW_SECTION_AREA, data: { render }, id }))
}

afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    dispose()
  }
})

describe('overview sections', () => {
  it("renders each plugin's section for the open agent", () => {
    contribute('declines', () => null)
    contribute('computer', ({ connectionId, profile }) => (
      <section data-testid="computer">
        {profile}@{connectionId ?? 'local'}
      </section>
    ))

    render(<OverviewSectionsSlot connectionId={null} profile="coder" />)

    expect(screen.getByTestId('computer').textContent).toBe('coder@local')
  })

  it('isolates a throwing section from the ones beside it', () => {
    contribute('boom', () => {
      throw new Error('section exploded')
    })
    contribute('computer', () => <section data-testid="computer">still here</section>)

    render(<OverviewSectionsSlot connectionId={null} profile="default" />)

    expect(screen.getByTestId('computer').textContent).toBe('still here')
  })

  it('keeps a section mounted across pane re-renders for the same agent', () => {
    let mounts = 0

    function Live() {
      useEffect(() => {
        mounts++
      }, [])

      return <section>live</section>
    }

    contribute('computer', () => <Live />)

    const { rerender } = render(<OverviewSectionsSlot connectionId={null} profile="default" />)
    rerender(<OverviewSectionsSlot connectionId={null} profile="default" />)

    expect(mounts).toBe(1)
  })
})
