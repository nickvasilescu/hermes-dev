// Fork-only (FORK.md § Staying current): scripts/fork/visual-check.mjs, the visual gate on an upstream merge.
import { expect, test } from 'vitest'

import {
  compareScreen,
  cssSelectors,
  normalizeSelector,
  splitTopLevel,
  verdict
} from '../scripts/fork/visual-check.mjs'

const region = (overrides = {}) => ({
  bg: 'rgb(255, 255, 255)',
  color: 'rgb(0, 0, 0)',
  count: 1,
  font: '"Mona Sans", sans-serif',
  rect: [0, 0, 280, 900],
  ...overrides
})

const screen = (overrides = {}) => ({
  fonts: ['JetBrains Mono', 'Mona Sans', 'Oswald'],
  ok: true,
  rail: ['Inbox', 'Computer', 'Usage'],
  regions: { 'global-nav': region({ rect: [0, 0, 56, 900] }), sidebar: region() },
  selectors: { '.portal-inbox-card': 5, '.portal-inbox-card[data-unread]': 0 },
  ...overrides
})

test('selectors come from every style rule, inside @media and @layer, never from keyframes or font faces', () => {
  const css = `
    /* .commented-out { color: red } */
    @import url('x.css');
    .card, .card-title { color: red }
    @media (width > 600px) { @layer fork { .wide .card { padding: 4px } } }
    @keyframes pulse { from { opacity: 0 } to { opacity: 1 } }
    @font-face { font-family: Oswald; src: url('o.woff2') }
    .quote::before { content: "{" }
    .after-quote { color: blue }
  `

  expect(cssSelectors(css).sort()).toEqual(['.after-quote', '.card', '.card-title', '.quote', '.wide .card'])
})

test('a selector is checked as it matches the resting screen', () => {
  expect(normalizeSelector('.row:hover::after')).toBe('.row')
  expect(normalizeSelector('.row:focus-visible > .icon')).toBe('.row > .icon')
  expect(normalizeSelector(".link:is(:hover, [aria-expanded='true'])")).toBe('.link')
  expect(normalizeSelector('.row:not(:hover)')).toBe('.row')
  expect(normalizeSelector('.row:not(.settled)')).toBe('.row:not(.settled)')
  expect(normalizeSelector('&.nested')).toBeNull()
  expect(normalizeSelector('::selection')).toBeNull()
})

test('commas inside :is() and attribute values do not split a selector list', () => {
  expect(splitTopLevel(":is(.a, .b) .c, [data-x='1,2'], .d")).toEqual([':is(.a, .b) .c', "[data-x='1,2']", '.d'])
})

test('identical captures report nothing', () => {
  expect(compareScreen(screen(), screen(), 0.004)).toEqual([])
  expect(verdict([])).toBe('same')
})

test('a fork style rule that stops matching is broken, one that never matched is not', () => {
  const findings = compareScreen(
    screen(),
    screen({ selectors: { '.portal-inbox-card': 0, '.portal-inbox-card[data-unread]': 0 } })
  )

  expect(findings).toEqual([
    expect.objectContaining({ details: ['.portal-inbox-card'], kind: 'style-lost', severity: 'broken' })
  ])
  expect(verdict(findings)).toBe('broken')
})

test('losing a shell region is broken; losing any other region is a change', () => {
  const withoutSidebar = { 'global-nav': screen().regions['global-nav'] }
  const extra = { ...screen().regions, 'usage-card': region() }

  expect(compareScreen(screen(), screen({ regions: withoutSidebar }))).toEqual([
    expect.objectContaining({ kind: 'region-missing', severity: 'broken' })
  ])
  expect(compareScreen(screen({ regions: extra }), screen())).toEqual([
    expect.objectContaining({ kind: 'region-missing', severity: 'changed' })
  ])
})

test('a fork font that text stops using is broken; a moved region, a new rail row and repainted pixels are changes', () => {
  const candidate = screen({
    fonts: ['JetBrains Mono', 'Mona Sans'],
    rail: ['Inbox', 'Computer', 'Usage', 'Kanban'],
    regions: { ...screen().regions, sidebar: region({ rect: [0, 0, 320, 900] }) }
  })
  const kinds = compareScreen(screen(), candidate, 0.2).map(f => `${f.severity}:${f.kind}`)

  expect(kinds).toEqual(['changed:region-moved', 'broken:font-gone', 'changed:rail', 'changed:pixels'])
})

test('a screen that never opened on either side is broken', () => {
  expect(compareScreen(screen(), { error: '[data-slot=thread] never appeared', ok: false })).toEqual([
    expect.objectContaining({ kind: 'screen-failed', severity: 'broken' })
  ])
})
