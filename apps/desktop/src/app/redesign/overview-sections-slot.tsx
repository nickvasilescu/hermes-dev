import { type FC, useMemo } from 'react'

import { useContributions } from '@/contrib'
import { ContribBoundary, ContribRender } from '@/contrib/react/boundary'
import {
  OVERVIEW_SECTION_AREA,
  type OverviewSectionContribution,
  type OverviewSectionProps
} from '@/lib/overview-sections'

const OverviewSectionEntry: FC<
  OverviewSectionProps & { id: string; render: OverviewSectionContribution['render'] }
> = ({ connectionId, id, profile, render }) => {
  // Stable component identity: ContribRender mounts this AS a component, so a fresh closure per
  // render would remount the section (and drop whatever it streams) on every pane update.
  const renderSection = useMemo(() => () => render({ connectionId, profile }), [connectionId, profile, render])

  return (
    <ContribBoundary id={id}>
      <ContribRender render={renderSection} />
    </ContribBoundary>
  )
}

/** The Overview pane's plugin sections (`overview.section`), each in its own error boundary. */
export const OverviewSectionsSlot: FC<OverviewSectionProps> = ({ connectionId, profile }) => {
  const contributions = useContributions(OVERVIEW_SECTION_AREA)

  return (
    <>
      {contributions.map(contribution => {
        const render = (contribution.data as OverviewSectionContribution | undefined)?.render

        return render ? (
          <OverviewSectionEntry
            connectionId={connectionId}
            id={contribution.id}
            key={contribution.id}
            profile={profile}
            render={render}
          />
        ) : null
      })}
    </>
  )
}
