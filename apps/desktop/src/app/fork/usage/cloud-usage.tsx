import { useStore } from '@nanostores/react'
import { useQuery } from '@tanstack/react-query'

import { queryClient } from '@/lib/query-client'
import { MINUTE } from '@/lib/time'
import { cloudUsage } from '@/store/cloud-workspace'
import { $activeConnectionId } from '@/store/connections'
import { $activeGatewayProfile } from '@/store/profile'

import { PageCard, PageSection } from '../../redesign/page-section'

export function CloudUsage() {
  const profile = useStore($activeGatewayProfile)
  const connection = useStore($activeConnectionId)
  const { data, isError } = useQuery(
    {
      queryKey: ['workspace-reservations', connection, profile],
      queryFn: () => cloudUsage(profile, connection),
      retry: false,
      refetchInterval: MINUTE
    },
    queryClient
  )

  if (!data?.providers.length) {
    return null
  }

  return (
    <PageSection className="usage-provider" meta={profile} title="Cloud sandboxes">
      <PageCard className="usage-provider-card">
        {data.providers.map(provider => (
          <div className="usage-account" key={provider.backend}>
            <div className="usage-account-head">
              <span className="usage-account-name">{provider.label}</span>
              <span className="ms-auto tabular-nums">
                {provider.minutes} of {provider.daily_minutes} min reserved
              </span>
              <span className="tabular-nums">≈ ${provider.estimated_usd.toFixed(2)}</span>
            </div>
          </div>
        ))}
        <p className="usage-silent-note">
          {isError && 'Last known values. '}Today (UTC) · Reserved compute estimate, not a bill. Storage is separate.
        </p>
      </PageCard>
    </PageSection>
  )
}
