import type { ReactNode } from 'react'

/**
 * OVERVIEW SECTIONS — rows a plugin adds to the right-hand Overview pane.
 *
 * Overview is the agent's at-a-glance page: status, what needs the person, its screen, routines,
 * items. Something a plugin owns that belongs at that glance (a shared computer the agent works on)
 * sits in this slot, after the agent's own screen and before Routines.
 *
 * Every registration is mounted, in `order`; each renders its section or `null` for an agent it
 * has nothing to say about. Use the pane's own section markup (`portal-overview-section`) so the
 * row reads like its neighbours.
 */

export const OVERVIEW_SECTION_AREA = 'overview.section'

/** Whose Overview is open. */
export interface OverviewSectionProps {
  /** The agent's connection, or null for this machine's own backend. */
  connectionId: null | string
  /** The agent's profile name. */
  profile: string
}

/** Payload of an `overview.section` contribution's `data`. */
export interface OverviewSectionContribution {
  /** Mounted as a component inside the contribution error boundary, so it can subscribe to its
   *  own stores; a throw degrades to an inline error, not a broken pane. */
  render: (props: OverviewSectionProps) => ReactNode
}
