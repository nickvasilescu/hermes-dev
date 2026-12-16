// Fork-only (FORK.md): the Usage page's words. English only, like the fork's other surfaces.
import type { LimitAccountState, LimitPace } from './usage-limits-view'

export const USAGE_COPY = {
  title: 'Usage',
  description: 'How much of each plan’s limits you have left, and what Hermes has spent.',
  tabs: { cost: 'Tokens & cost', limits: 'Limits' },
  refresh: 'Refresh',
  refreshing: 'Refreshing…',
  updated: (ago: string) => `Updated ${ago}`,
  left: (percent: number) => `${percent}% left`,
  resets: (when: string) => `Resets ${when}`,
  defaultProvider: 'Default',
  limitedUntil: (when: null | string) => (when ? `Limited until ${when}` : 'Limited'),
  windowTip: (remaining: number, timeLeft: null | number) =>
    timeLeft === null ? `${remaining}% left` : `${remaining}% left · ${timeLeft}% of the window left`,
  paceLine: 'The tick is where even spending would be.',
  pace: {
    ahead: 'Ahead of pace: spending faster than the window elapses',
    on: 'On pace with the window',
    under: 'Under pace: headroom left for the rest of the window'
  } satisfies Record<LimitPace, string>,
  accountState: {
    limited: 'Limited',
    ready: '',
    unavailable: 'Signed out',
    unknown: 'Checking…'
  } satisfies Record<LimitAccountState, string>,
  accountEmpty: {
    limited: 'Out of quota for now.',
    ready: 'No limits reported yet.',
    unavailable: 'This login needs signing in again.',
    unknown: 'Hermes is reading this account’s limits.'
  } satisfies Record<LimitAccountState, string>,
  silent: (names: string[]) =>
    `${joinNames(names)} ${names.length === 1 ? 'doesn’t' : 'don’t'} report limits to Hermes.`,
  apps: {
    title: 'Other apps on this Mac',
    description: 'Read from each app’s own command line, so they show whichever Hermes this window is connected to.'
  },
  emptyTitle: 'No plan limits to show',
  emptyBody:
    'Hermes reads limits from Claude (Pro/Max sign-in), ChatGPT/Codex and OpenRouter accounts. Sign one in under Settings ▸ Providers.',
  errorTitle: 'Couldn’t read your limits',
  retry: 'Try again',
  rail: {
    label: 'Usage',
    tip: (name: string, window: string, percent: number) => `${name} · ${window}: ${percent}% left`,
    limited: (count: number) => (count === 1 ? 'A plan is out of quota' : `${count} plans are out of quota`)
  },
  palette: { open: 'Open usage limits', keywords: ['usage', 'limits', 'quota', 'rate limit', 'plan', 'tokens', 'cost'] }
} as const

function joinNames(names: string[]): string {
  if (names.length <= 1) {
    return names[0] ?? ''
  }

  return `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`
}
