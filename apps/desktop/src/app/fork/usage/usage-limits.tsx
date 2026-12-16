// Fork-only (FORK.md): the Usage page's Limits tab — one card per signed-in provider, one row per
// usage window: what's left, a bar with a pace tick, and when it resets.
import type { CSSProperties } from 'react'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Skeleton } from '@/components/ui/skeleton'
import { Tip } from '@/components/ui/tooltip'
import { formatReset } from '@/lib/provider-limit'
import { cn } from '@/lib/utils'

import { PageCard, PageSection, PageSectionHeader } from '../../redesign/page-section'

import { USAGE_COPY as copy } from './usage-copy'
import {
  formatResetsIn,
  type LimitAccount,
  type LimitProvider,
  type LimitWindow,
  paceOf,
  toneOf,
  type UsageLimitsView
} from './usage-limits-view'

function resetLabel(resetMs: null | number, now: number): null | string {
  const resetsIn = formatResetsIn(resetMs, now)
  const at = resetMs === null ? null : formatReset(resetMs, now)

  return resetsIn && at ? `${at} · ${resetsIn}` : (at ?? resetsIn)
}

function WindowTip({ now, window }: { now: number; window: LimitWindow }) {
  const pace = paceOf(window)
  const reset = resetLabel(window.resetMs, now)

  return (
    <span className="grid gap-0.5">
      <span>{copy.windowTip(window.remaining, window.timeLeft)}</span>
      {pace && <span className="opacity-70">{copy.pace[pace]}</span>}
      {window.timeLeft !== null && <span className="opacity-70">{copy.paceLine}</span>}
      {reset && <span className="opacity-70">{copy.resets(reset)}</span>}
    </span>
  )
}

function WindowRow({ now, window }: { now: number; window: LimitWindow }) {
  const tone = toneOf(window.remaining)
  const resetsIn = formatResetsIn(window.resetMs, now)
  const at = window.resetMs === null ? null : formatReset(window.resetMs, now)

  return (
    <div className="usage-limit-row" data-slot="usage-limit-row" data-tone={tone}>
      <span className="usage-limit-label">{window.label}</span>
      <Tip label={<WindowTip now={now} window={window} />}>
        <span
          aria-label={`${window.label}: ${copy.left(window.remaining)}${resetsIn ? `, resets ${resetsIn}` : ''}`}
          className="usage-limit-bar"
          role="img"
          style={{ '--usage-left': `${window.remaining}%` } as CSSProperties}
          tabIndex={0}
        >
          <span aria-hidden className="usage-limit-fill" />
          {window.timeLeft !== null && (
            <span
              aria-hidden
              className="usage-limit-pace"
              data-pace={paceOf(window) ?? undefined}
              style={{ '--usage-pace': `${window.timeLeft}%` } as CSSProperties}
            />
          )}
        </span>
      </Tip>
      <span className="usage-limit-left">{copy.left(window.remaining)}</span>
      {resetsIn ? (
        <Tip label={at ? copy.resets(at) : resetsIn}>
          <span className="usage-limit-reset">{resetsIn}</span>
        </Tip>
      ) : (
        <span className="usage-limit-reset" />
      )}
    </div>
  )
}

function AccountBlock({ account, now }: { account: LimitAccount; now: number }) {
  const state = copy.accountState[account.state]
  const until = account.state === 'limited' ? resetLabel(account.resetMs, now) : null

  return (
    <div className="usage-account" data-slot="usage-account" data-state={account.state}>
      {account.label && (
        <div className="usage-account-head">
          <span className="usage-account-name">{account.label}</span>
          {state && (
            <Badge size="xs" variant={account.state === 'limited' ? 'warn' : 'muted'}>
              {account.state === 'limited' ? copy.limitedUntil(until) : state}
            </Badge>
          )}
        </div>
      )}
      {account.windows.length > 0 ? (
        account.windows.map(window => <WindowRow key={window.key} now={now} window={window} />)
      ) : (
        <p className="usage-account-empty">{copy.accountEmpty[account.state]}</p>
      )}
    </div>
  )
}

function ProviderCard({ heading, now, provider }: { heading?: 'h3'; now: number; provider: LimitProvider }) {
  const limitedUntil =
    provider.limitedUntilMs === null
      ? null
      : copy.limitedUntil(Number.isFinite(provider.limitedUntilMs) ? resetLabel(provider.limitedUntilMs, now) : null)

  return (
    <PageSection
      className="usage-provider"
      data-origin={provider.origin}
      heading={heading}
      meta={
        <span className="usage-provider-meta">
          {provider.plan && <span>{provider.plan}</span>}
          {provider.current && (
            <Badge size="xs" variant="muted">
              {copy.defaultProvider}
            </Badge>
          )}
        </span>
      }
      title={provider.name}
    >
      <PageCard className="usage-provider-card">
        {limitedUntil && (
          <p className="usage-provider-limited" role="status">
            {limitedUntil}
          </p>
        )}
        {provider.accounts.map(account => (
          <AccountBlock account={account} key={account.id} now={now} />
        ))}
      </PageCard>
    </PageSection>
  )
}

function LimitsSkeleton() {
  return (
    <PageSection aria-busy="true" className="usage-provider">
      <Skeleton className="h-4 w-32" />
      <PageCard className="usage-provider-card">
        {[0, 1].map(index => (
          <div className="usage-limit-row" key={index}>
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-2 w-full" />
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-3 w-12" />
          </div>
        ))}
      </PageCard>
    </PageSection>
  )
}

/** An app's own words, with its `command` spans drawn as code. */
function AppMessage({ text }: { text: string }) {
  return (
    <>
      {text.split('`').map((part, index) =>
        index % 2 === 1 ? (
          <code className="usage-app-note-code" key={index}>
            {part}
          </code>
        ) : (
          part
        )
      )}
    </>
  )
}

interface UsageLimitsProps {
  error: null | string
  loading: boolean
  now: number
  onRetry: () => void
  view: UsageLimitsView
}

/** The Limits tab's body under the sticky bar. */
export function UsageLimits({ error, loading, now, onRetry, view }: UsageLimitsProps) {
  if (loading) {
    return <LimitsSkeleton />
  }

  if (error && view.providers.length === 0) {
    return (
      <div role="alert">
        <EmptyState
          action={
            <Button onClick={onRetry} variant="secondary">
              {copy.retry}
            </Button>
          }
          description={error}
          title={copy.errorTitle}
        />
      </div>
    )
  }

  const hermes = view.providers.filter(provider => provider.origin === 'hermes')
  const apps = view.providers.filter(provider => provider.origin === 'app')

  return (
    <>
      {hermes.length > 0
        ? hermes.map(provider => <ProviderCard key={provider.slug} now={now} provider={provider} />)
        : apps.length === 0 && <EmptyState description={copy.emptyBody} title={copy.emptyTitle} />}
      {view.silent.length > 0 && (
        <p className={cn('usage-silent-note', view.providers.length === 0 && 'text-center')}>
          {copy.silent(view.silent)}
        </p>
      )}
      {(apps.length > 0 || view.appNotes.length > 0) && (
        <PageSectionHeader className="usage-group-head" description={copy.apps.description} title={copy.apps.title} />
      )}
      {apps.map(provider => (
        <ProviderCard heading="h3" key={provider.slug} now={now} provider={provider} />
      ))}
      {view.appNotes.map(note => (
        <p className="usage-silent-note" data-slot="usage-app-note" key={note.id}>
          <span className="usage-app-note-name">{note.name}:</span> <AppMessage text={note.message} />
        </p>
      ))}
    </>
  )
}
