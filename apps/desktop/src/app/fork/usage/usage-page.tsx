// Fork-only (FORK.md): the Usage page T3 Code users know — opened from the rail foot's Usage row,
// ⌘K "Open usage limits" or ⌘U. Limits shows each signed-in plan's windows; Tokens & cost is the
// same analytics card Settings ▸ Usage draws.
import './usage-page.css'

import { useMemo, useState } from 'react'

import { Button } from '@/components/ui/button'
import { PixelIcon } from '@/components/ui/pixel-icon'
import { Tip } from '@/components/ui/tooltip'
import { MINUTE, relativeTime } from '@/lib/time'

import { useRefreshHotkey } from '../../hooks/use-refresh-hotkey'
import { useRouteEnumParam } from '../../hooks/use-route-enum-param'
import { PageHeader, PageHeaderSentinel, PageStickyBar, PageTabs, usePageStickyTitle } from '../../redesign/page-header'
import { UsageAnalyticsCard } from '../../settings/usage'

import { CloudUsage } from './cloud-usage'
import { USAGE_COPY as copy } from './usage-copy'
import { UsageLimits } from './usage-limits'
import { useUsageLimits } from './use-usage-limits'

const TABS = ['limits', 'cost'] as const

type UsageTab = (typeof TABS)[number]

function updatedLabel(updatedAt: null | number, now: number): null | string {
  if (updatedAt === null) {
    return null
  }

  return copy.updated(now - updatedAt < MINUTE ? 'just now' : relativeTime(updatedAt, now))
}

export function UsagePage() {
  const [tab, setTab] = useRouteEnumParam<UsageTab>('tab', TABS, 'limits')
  const limits = useUsageLimits(true)
  const [scrollNode, setScrollNode] = useState<HTMLDivElement | null>(null)
  const [sentinelNode, setSentinelNode] = useState<HTMLDivElement | null>(null)
  const stickyPinned = usePageStickyTitle(scrollNode, sentinelNode)
  const updated = updatedLabel(limits.updatedAt, limits.now)

  useRefreshHotkey(limits.refresh, tab === 'limits')

  const tabItems = useMemo(() => TABS.map(id => ({ id, label: copy.tabs[id] })), [])

  const refresh = tab === 'limits' && (
    <>
      {updated && <span className="usage-updated">{updated}</span>}
      <Tip label={limits.refreshing ? copy.refreshing : copy.refresh}>
        <Button
          aria-label={limits.refreshing ? copy.refreshing : copy.refresh}
          className="usage-refresh"
          data-busy={limits.refreshing || undefined}
          disabled={limits.refreshing}
          onClick={limits.refresh}
          size="icon"
          variant="secondary"
        >
          <PixelIcon name={limits.refreshing ? 'loader' : 'refresh'} />
        </Button>
      </Tip>
    </>
  )

  return (
    <section aria-label={copy.title} className="usage-page" data-page-surface="" data-slot="usage-page">
      <div className="usage-stage page-stage" data-scrolls="" ref={setScrollNode}>
        <PageHeader description={copy.description} title={copy.title} />
        <PageHeaderSentinel ref={setSentinelNode} />
        <PageStickyBar
          showTitle={stickyPinned}
          tabs={<PageTabs label={copy.title} onChange={id => setTab(id as UsageTab)} tabs={tabItems} value={tab} />}
          title={copy.title}
        >
          {refresh}
        </PageStickyBar>
        <CloudUsage key={limits.updatedAt} />
        {tab === 'limits' ? (
          <UsageLimits
            error={limits.error}
            loading={limits.loading}
            now={limits.now}
            onRetry={limits.refresh}
            view={limits.view}
          />
        ) : (
          <UsageAnalyticsCard />
        )}
      </div>
    </section>
  )
}
