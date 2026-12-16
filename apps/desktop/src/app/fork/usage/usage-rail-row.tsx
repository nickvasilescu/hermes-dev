// Fork-only (FORK.md): the Usage row in the redesigned rail's foot, where T3 Code keeps its Usage
// button. It opens the Usage page and, at a glance, warns before a plan runs dry: a dot (amber at
// or under 20% left, red once something is out) and, while the rail is wide, the share left.
import './usage-rail-row.css'

import { useLocation, useNavigate } from 'react-router'

import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'

import { navigateToWorkspacePage } from '../../routes'

import { USAGE_ROUTE } from './register-usage'
import { USAGE_COPY as copy } from './usage-copy'
import { headlineTone, LIMIT_NOTICE_PERCENT, type UsageLimitsView } from './usage-limits-view'
import { useUsageLimits } from './use-usage-limits'

function railTip(view: UsageLimitsView): string {
  const headline = view.headline
  const parts: string[] = [copy.rail.label]

  if (view.limitedCount > 0) {
    parts.push(copy.rail.limited(view.limitedCount))
  } else if (headline) {
    const { account, provider, window } = headline
    const where = account.label ? `${provider.name} · ${account.label}` : provider.name

    parts.push(copy.rail.tip(where, window.label, window.remaining))
  }

  return parts.join(' · ')
}

export function UsageRailRow() {
  const navigate = useNavigate()
  const { pathname } = useLocation()
  const { view } = useUsageLimits()
  const active = pathname === USAGE_ROUTE
  const tone = headlineTone(view)
  const tip = railTip(view)
  const remaining = view.headline?.window.remaining
  const showLeft = remaining !== undefined && remaining <= LIMIT_NOTICE_PERCENT

  return (
    <Tip label={tip} placement="left-rail">
      <button
        aria-current={active ? 'page' : undefined}
        aria-description={tip === copy.rail.label ? undefined : tip}
        aria-label={copy.rail.label}
        className="portal-nav-row"
        data-context-menu-skip=""
        data-slot="global-nav-usage"
        data-tone={tone ?? undefined}
        onClick={() => navigateToWorkspacePage(navigate, USAGE_ROUTE)}
        type="button"
      >
        <span aria-hidden className="portal-nav-row-icon">
          <Codicon name="graph" />
          {tone && <span aria-hidden className="portal-nav-row-dot" data-slot="rail-alert" data-usage-tone={tone} />}
        </span>
        <span className="portal-nav-row-label">{copy.rail.label}</span>
        {showLeft && (
          <span aria-hidden className="portal-nav-row-count usage-rail-count">
            {remaining}%
          </span>
        )}
      </button>
    </Tip>
  )
}
