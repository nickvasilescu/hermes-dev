#!/usr/bin/env node
// Fork visual check: after a merge, does the fork's UI still look and apply the way it did?
//
//   node scripts/fork/visual-check.mjs --base <worktree> --candidate <worktree>
//        [--out <dir>] [--screens new-chat,chat,...] [--session <id>] [--minutes 20] [--keep]
//
// Typecheck and tests prove the merged code runs; they don't see a sidebar that quietly lost its
// styling because upstream renamed a class the fork's CSS targets. This runs a hidden preview of
// each checkout (`dev-app.mjs preview`: no Dock icon, never takes focus, the real ~/.hermes chats),
// opens the same screens in both at the same moment and compares them:
//   - fork styling: selectors from the fork's own CSS (files it added or changed on top of upstream)
//     that still exist in the candidate, matched something on a screen in the base and match
//     nothing in the candidate. That is upstream moving what the fork styles.
//   - regions: the app's `data-slot` regions present, placed and sized the same, same fonts.
//   - fonts: a font family the base renders text in that the candidate no longer uses.
//   - rail: the left rail's rows.
//   - pixels: the share of pixels that changed, with a diff image. Live chats make this a hint.
// Writes report.json and report.html (base | candidate | diff per screen) to --out and prints a
// summary. Verdict: `same`, `changed` (looks different, fork styling intact) or `broken` (fork
// styling, a fork font or a shell region lost). Exit code 3 when broken.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const DEV_APP = path.join(HERE, 'dev-app.mjs')
const PREVIEWS_DIR = path.join(os.homedir(), 'Library', 'Application Support', 'Hermes Dev', 'previews')

export const VIEWPORT = { height: 900, width: 1440 }
// Below this share of changed pixels a screen reads as unchanged (live rows, relative times).
export const PIXEL_NOISE = 0.01
// Regions whose loss means the fork's shell is gone, not just restyled.
export const SHELL_REGIONS = ['global-nav', 'sidebar', 'portal-inbox', 'composer-dock', 'thread', 'portal-status-bar']
const MOVE_TOLERANCE_PX = 8
const CDP_TIMEOUT_MS = 6 * 60_000
const MIN_REGION_AREA = 4000

export const SCREENS = [
  { id: 'new-chat', ready: '[data-slot=composer-dock]', route: () => '/', title: 'New chat' },
  { id: 'chat', ready: '[data-slot=thread]', route: ctx => `/${ctx.sessionId}`, title: 'An open chat' },
  { id: 'inbox', ready: '[data-slot=global-nav]', route: () => '/inbox', title: 'Inbox page' },
  { id: 'usage', ready: '[data-slot=global-nav]', route: () => '/usage', title: 'Usage' },
  { id: 'computer', ready: '[data-slot=global-nav]', route: () => '/computer', title: 'Computer' },
  { id: 'settings', ready: '[data-slot=global-nav]', route: () => '/settings', title: 'Settings' }
]

// ── Fork CSS → selectors (pure; tests-js/fork-visual-check.test.mjs) ───────────────────────────────

const GROUPING_AT_RULES = new Set(['media', 'supports', 'layer', 'container', 'scope', 'document'])
const PSEUDO_ELEMENT = /::[\w-]+(\([^)]*\))?/g
const LEGACY_PSEUDO_ELEMENT = /:(?:before|after|first-line|first-letter|placeholder|selection|marker|backdrop)\b/g
const INTERACTION_PSEUDO =
  /:(?:hover|focus-visible|focus-within|focus|active|visited|target|autofill|placeholder-shown)\b/g
const EMPTY_FUNCTIONAL_PSEUDO = /:(?:not|is|where|has)\(\s*\)/g
const ALTERNATIVES = /:(?:is|where)\(([^()]*)\)/g

/** Index of the brace that closes the block opened at `open`, skipping quoted strings. */
function blockEnd(text, open) {
  let depth = 0

  for (let i = open; i < text.length; i += 1) {
    const ch = text[i]

    if (ch === '"' || ch === "'") {
      i = text.indexOf(ch, i + 1)

      if (i < 0) {
        return text.length - 1
      }
    } else if (ch === '{') {
      depth += 1
    } else if (ch === '}' && --depth === 0) {
      return i
    }
  }

  return text.length - 1
}

/** Split on `sep` outside parentheses and brackets (`:is(a, b), c` → two parts). */
export function splitTopLevel(text, sep = ',') {
  const parts = []
  let depth = 0
  let start = 0

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    depth += ch === '(' || ch === '[' ? 1 : ch === ')' || ch === ']' ? -1 : 0

    if (ch === sep && depth === 0) {
      parts.push(text.slice(start, i))
      start = i + 1
    }
  }

  parts.push(text.slice(start))

  return parts.map(p => p.trim()).filter(Boolean)
}

/**
 * A selector as it matches a resting screen: pseudo-elements and interaction states removed
 * (`.row:hover::after` styles `.row`). Null for what can't be checked statically (nested `&`).
 */
export function normalizeSelector(selector) {
  if (selector.includes('&')) {
    return null
  }

  const plain = selector
    .replace(PSEUDO_ELEMENT, '')
    .replace(LEGACY_PSEUDO_ELEMENT, '')
    .replace(INTERACTION_PSEUDO, '')
    // `:is(:hover, [aria-expanded])` styles the resting element too once a state alternative is gone.
    .replace(ALTERNATIVES, (match, args) => (args.split(',').some(arg => !arg.trim()) ? '' : match))
    .replace(EMPTY_FUNCTIONAL_PSEUDO, '')
    .replace(/\s+/g, ' ')
    .trim()

  return plain && !/[>+~]$/.test(plain) ? plain : null
}

function addSelectors(found, prelude) {
  for (const part of splitTopLevel(prelude)) {
    const selector = normalizeSelector(part)

    if (selector) {
      found.add(selector)
    }
  }
}

/** Every style rule's selector in a stylesheet, inside @media/@supports/@layer too. */
export function cssSelectors(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const found = new Set()
  let start = 0

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]

    if (ch === ';' || ch === '}') {
      start = i + 1
    } else if (ch === '{') {
      const prelude = text.slice(start, i).trim()
      const atRule = /^@([\w-]+)/.exec(prelude)?.[1]

      if (atRule && GROUPING_AT_RULES.has(atRule)) {
        start = i + 1
        continue
      }

      if (!atRule) {
        addSelectors(found, prelude)
      }

      i = blockEnd(text, i)
      start = i + 1
    }
  }

  return [...found]
}

// ── Comparing two screens (pure) ────────────────────────────────────────────────────────────────

const finding = (severity, kind, message, details = undefined) => ({
  severity,
  kind,
  message,
  ...(details ? { details } : {})
})

function lostStyling(base, candidate) {
  const lost = Object.keys(base.selectors).filter(s => base.selectors[s] > 0 && candidate.selectors[s] === 0)

  return lost.length
    ? [finding('broken', 'style-lost', `${lost.length} fork style rule(s) no longer match anything`, lost)]
    : []
}

function moved(a, b) {
  return a.rect.some((value, i) => Math.abs(value - b.rect[i]) > MOVE_TOLERANCE_PX)
}

function regionFindings(name, a, b) {
  const shell = SHELL_REGIONS.includes(name)

  if (!b) {
    return [finding(shell ? 'broken' : 'changed', 'region-missing', `Region \`${name}\` is gone`)]
  }

  const out = []

  if (a.font !== b.font) {
    out.push(finding(shell ? 'broken' : 'changed', 'region-font', `\`${name}\` font: ${a.font} → ${b.font}`))
  }

  if ((shell || (a.count === 1 && b.count === 1)) && moved(a, b)) {
    out.push(finding('changed', 'region-moved', `\`${name}\` moved/resized: [${a.rect}] → [${b.rect}]`))
  }

  if (a.color !== b.color || a.bg !== b.bg) {
    out.push(finding('changed', 'region-colour', `\`${name}\` colours: ${a.color} on ${a.bg} → ${b.color} on ${b.bg}`))
  }

  return out
}

function regionChanges(base, candidate) {
  const out = Object.entries(base.regions).flatMap(([name, region]) =>
    regionFindings(name, region, candidate.regions[name])
  )
  const added = Object.keys(candidate.regions).filter(name => !base.regions[name])

  return added.length ? [...out, finding('changed', 'region-added', `New region(s): ${added.join(', ')}`)] : out
}

function fontChanges(base, candidate) {
  const gone = base.fonts.filter(family => !candidate.fonts.includes(family))

  return gone.length ? [finding('broken', 'font-gone', `Text no longer uses: ${gone.join(', ')}`)] : []
}

function railChanges(base, candidate) {
  const added = candidate.rail.filter(label => !base.rail.includes(label))
  const removed = base.rail.filter(label => !candidate.rail.includes(label))

  if (!added.length && !removed.length) {
    return []
  }

  const parts = [added.length && `added ${added.join(', ')}`, removed.length && `removed ${removed.join(', ')}`]

  return [finding('changed', 'rail', `Left rail: ${parts.filter(Boolean).join('; ')}`)]
}

/** What changed between the base and candidate captures of one screen. */
export function compareScreen(base, candidate, pixelRatio = 0) {
  if (!base.ok || !candidate.ok) {
    return [
      finding(
        'broken',
        'screen-failed',
        `Screen didn't open: base ${base.error ?? 'ok'}, candidate ${candidate.error ?? 'ok'}`
      )
    ]
  }

  const pixels =
    pixelRatio > PIXEL_NOISE
      ? [finding('changed', 'pixels', `${(pixelRatio * 100).toFixed(1)}% of pixels changed`)]
      : []

  return [
    ...lostStyling(base, candidate),
    ...regionChanges(base, candidate),
    ...fontChanges(base, candidate),
    ...railChanges(base, candidate),
    ...pixels
  ]
}

export function verdict(findings) {
  if (findings.some(f => f.severity === 'broken')) {
    return 'broken'
  }

  return findings.length ? 'changed' : 'same'
}

// ── In-page probes (serialized into Runtime.evaluate) ───────────────────────────────────────────

/* eslint-disable no-undef -- these run in the renderer */
function pageFreeze() {
  const style = document.getElementById('visual-check-freeze') ?? document.createElement('style')
  style.id = 'visual-check-freeze'
  // Live media, toasts, the new-chat placeholder (picked at random) and running animations differ
  // between two captures of the same screen.
  style.textContent = `*, *::before, *::after { animation-duration: 0s !important; animation-delay: 0s !important;
    transition: none !important; caret-color: transparent !important; }
    canvas, video, webview, iframe, [data-slot='portal-composer-placeholder'],
    body > [role='region']:has([data-slot='card-stack']) { visibility: hidden !important; }`
  document.head.append(style)
}

async function pageSettle({ ready, timeoutMs, quietMs }) {
  const deadline = Date.now() + timeoutMs
  const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

  while (!document.querySelector(ready)) {
    if (Date.now() > deadline) {
      return { ok: false, error: `${ready} never appeared` }
    }

    await sleep(100)
  }

  let last = Date.now()
  const observer = new MutationObserver(() => (last = Date.now()))
  observer.observe(document.body, { attributes: true, characterData: true, childList: true, subtree: true })

  while (Date.now() - last < quietMs && Date.now() < deadline) {
    await sleep(100)
  }

  observer.disconnect()
  await document.fonts.ready
  await sleep(150)

  return { ok: true }
}

function pageFingerprint({ selectors, minArea }) {
  const shown = el => {
    const r = el.getBoundingClientRect()

    return r.width > 0 && r.height > 0
  }

  const counts = {}

  for (const selector of selectors) {
    try {
      counts[selector] = [...document.querySelectorAll(selector)].filter(shown).length
    } catch {
      // Not a selector this engine parses; nothing to compare.
    }
  }

  const regions = {}

  for (const el of document.querySelectorAll('[data-slot]')) {
    const r = el.getBoundingClientRect()
    const name = el.dataset.slot
    const onScreen = r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth

    if (r.width * r.height < minArea || !onScreen || !shown(el) || getComputedStyle(el).visibility === 'hidden') {
      continue
    }

    if (regions[name]) {
      regions[name].count += 1
      continue
    }

    const cs = getComputedStyle(el)
    regions[name] = {
      bg: cs.backgroundColor,
      color: cs.color,
      count: 1,
      font: cs.fontFamily,
      rect: [r.x, r.y, r.width, r.height].map(Math.round)
    }
  }

  const fonts = new Set()

  for (const el of [...document.querySelectorAll('body *')].slice(0, 6000)) {
    const text = [...el.childNodes].some(n => n.nodeType === 3 && n.textContent.trim())

    if (text && shown(el)) {
      fonts.add(getComputedStyle(el).fontFamily.split(',')[0].replace(/["']/g, '').trim())
    }
  }

  const rail = [...document.querySelectorAll('[data-slot=global-nav] button, [data-slot=global-nav] a')]
    .filter(shown)
    // Live counters (`Upstream · 149`, unread badges) aren't a change to the rail.
    .map(el => (el.getAttribute('aria-label') || el.textContent || '').replace(/\d+/g, '#').trim())
    .filter(Boolean)

  return {
    fonts: [...fonts].sort(),
    ok: true,
    rail: [...new Set(rail)],
    regions,
    route: location.hash,
    selectors: counts
  }
}

async function pageDiff({ a, b, channelTolerance }) {
  const load = src =>
    new Promise((resolve, reject) => {
      const img = new Image()
      img.onload = () => resolve(img)
      img.onerror = reject
      img.src = `data:image/png;base64,${src}`
    })

  const [ia, ib] = await Promise.all([load(a), load(b)])
  const width = Math.max(ia.width, ib.width)
  const height = Math.max(ia.height, ib.height)
  const pixels = img => {
    const canvas = new OffscreenCanvas(width, height)
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)

    return ctx.getImageData(0, 0, width, height)
  }

  const da = pixels(ia)
  const db = pixels(ib)
  const out = new ImageData(width, height)
  let changed = 0

  for (let i = 0; i < da.data.length; i += 4) {
    const delta = Math.max(
      Math.abs(da.data[i] - db.data[i]),
      Math.abs(da.data[i + 1] - db.data[i + 1]),
      Math.abs(da.data[i + 2] - db.data[i + 2])
    )
    const grey = (db.data[i] + db.data[i + 1] + db.data[i + 2]) / 3
    const hit = delta > channelTolerance
    changed += hit ? 1 : 0
    out.data.set(hit ? [230, 30, 60, 255] : [grey, grey, grey, 70], i)
  }

  const canvas = new OffscreenCanvas(width, height)
  canvas.getContext('2d').putImageData(out, 0, 0)
  const blob = await canvas.convertToBlob({ type: 'image/png' })
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let binary = ''

  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  }

  return { png: btoa(binary), ratio: changed / (width * height) }
}
/* eslint-enable no-undef */

// ── CDP + previews ──────────────────────────────────────────────────────────────────────────────

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const log = message => process.stderr.write(`[visual-check] ${message}\n`)

async function openSession(url) {
  const ws = new WebSocket(url)
  const pending = new Map()
  let nextId = 0

  ws.onmessage = event => {
    const msg = JSON.parse(event.data)
    pending.get(msg.id)?.(msg)
    pending.delete(msg.id)
  }

  // A preview that quits (its deadline, a crash) must fail the run, not leave it waiting forever.
  ws.onclose = () => {
    for (const settle of pending.values()) {
      settle({ error: { message: 'the preview window went away' } })
    }

    pending.clear()
  }

  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })

  const send = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++nextId
      const timer = setTimeout(
        () => pending.get(id)?.({ error: { message: `no answer in ${CDP_TIMEOUT_MS / 1000} s` } }),
        CDP_TIMEOUT_MS
      )
      pending.set(id, msg => {
        clearTimeout(timer)
        pending.delete(id)

        return msg.error ? reject(new Error(`${method}: ${msg.error.message}`)) : resolve(msg.result)
      })
      ws.send(JSON.stringify({ id, method, params }))
    })

  const call = async (fn, arg = {}) => {
    const expression = `(${fn.toString()})(${JSON.stringify(arg)})`
    const res = await send('Runtime.evaluate', { awaitPromise: true, expression, returnByValue: true })

    if (res.exceptionDetails) {
      throw new Error(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text)
    }

    return res.result.value
  }

  return { call, close: () => ws.close(), send }
}

/** The app reloads itself while it boots; a settle cut short by a reload starts over. */
async function settleThroughReloads(session, ready, deadline) {
  while (Date.now() < deadline) {
    try {
      return await session.call(pageSettle, { quietMs: 1500, ready, timeoutMs: deadline - Date.now() })
    } catch (error) {
      if (!/context was destroyed|Cannot find context/.test(error.message)) {
        throw error
      }

      await sleep(1000)
    }
  }

  return { error: 'timed out', ok: false }
}

/** Attach to a preview's window once the app has booted. */
async function attach(preview, timeoutMs = 5 * 60_000) {
  const deadline = Date.now() + timeoutMs

  while (Date.now() < deadline) {
    const list = await fetch(`http://127.0.0.1:${preview.cdp}/json/list`)
      .then(res => res.json())
      .catch(() => [])
    const page = list.find(p => p.type === 'page' && p.url.includes(`:${preview.vite}`))

    if (page) {
      log(`${path.basename(preview.root)}: attached on CDP ${preview.cdp}`)
      const session = await openSession(page.webSocketDebuggerUrl)
      const booted = await settleThroughReloads(session, '[data-slot=global-nav]', deadline)

      if (!booted.ok) {
        throw new Error(`${preview.root}: the app never finished booting`)
      }

      await session.send('Emulation.setDeviceMetricsOverride', { deviceScaleFactor: 1, mobile: false, ...VIEWPORT })
      await session.call(pageFreeze)
      log(`${path.basename(preview.root)}: booted`)

      return session
    }

    await sleep(1000)
  }

  throw new Error(`${preview.root}: no preview window on CDP ${preview.cdp}`)
}

function devApp(args) {
  // A preview hides its window with app.hide() unless asked to keep vsync, and a hidden window
  // never paints a new frame: a viewport change then leaves Page.captureScreenshot waiting forever.
  const env = { ...process.env, HERMES_PREVIEW_KEEP_VSYNC: '1' }
  const res = spawnSync(process.execPath, [DEV_APP, ...args], { encoding: 'utf8', env })

  if (res.status !== 0) {
    throw new Error(`dev-app.mjs ${args.join(' ')} failed: ${res.stderr.trim().split('\n').pop()}`)
  }

  return JSON.parse(res.stdout)
}

const stopPreview = root => devApp(['preview-stop', root])

const previewRunning = userData => spawnSync('pgrep', ['-f', `--user-data-dir=${userData}`]).status === 0

/** A fresh preview: one already running for this checkout may be hidden the way that can't be captured. */
async function startPreview(root, minutes) {
  stopPreview(root)
  // The old window holds the checkout's single-instance lock until its last process exits.
  const userData = path.join(PREVIEWS_DIR, `${path.basename(root)}-userData`)
  const deadline = Date.now() + 60_000

  while (previewRunning(userData) && Date.now() < deadline) {
    await sleep(500)
  }

  return devApp(['preview', root, '--minutes', String(minutes)])
}

// ── Inputs ──────────────────────────────────────────────────────────────────────────────────────

function git(cwd, args) {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' })

  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')}: ${res.stderr.trim()}`)
  }

  return res.stdout.trim()
}

/** Selectors from the CSS the fork added or changed on top of upstream, as the candidate has it. */
export function forkSelectors(root, upstreamRef) {
  const base = git(root, ['merge-base', upstreamRef, 'HEAD'])
  const files = git(root, ['diff', '--name-only', '--diff-filter=AM', base, 'HEAD', '--', 'apps/desktop/src/*.css'])
    .split('\n')
    .filter(Boolean)

  return {
    files,
    selectors: [...new Set(files.flatMap(file => cssSelectors(fs.readFileSync(path.join(root, file), 'utf8'))))]
  }
}

/** A settled desktop chat both previews can open: idle for 30 minutes, small enough to load fast. */
function pickSession() {
  const db = path.join(process.env.HERMES_HOME || path.join(os.homedir(), '.hermes'), 'state.db')
  const sql =
    "select id from sessions where source = 'local' and hidden = 0 and archived = 0 and message_count between 6 and 200 " +
    "and last_activity_at < strftime('%s', 'now') - 1800 order by last_activity_at desc limit 1"
  const res = spawnSync('sqlite3', ['-readonly', db, sql], { encoding: 'utf8' })

  return res.stdout.trim() || null
}

export function parseArgs(argv) {
  const flag = name => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
  const base = flag('--base')
  const candidate = flag('--candidate')

  if (!base || !candidate) {
    throw new Error(
      'usage: visual-check.mjs --base <worktree> --candidate <worktree> [--out <dir>] [--screens a,b] [--session <id>] [--minutes N] [--keep]'
    )
  }

  const wanted = flag('--screens')?.split(',')

  return {
    base: path.resolve(base),
    candidate: path.resolve(candidate),
    keep: argv.includes('--keep'),
    minutes: Number(flag('--minutes')) || 20,
    out: flag('--out'),
    screens: wanted ? SCREENS.filter(s => wanted.includes(s.id)) : SCREENS,
    session: flag('--session'),
    upstream: flag('--upstream') ?? 'upstream/main'
  }
}

// ── Capture + report ────────────────────────────────────────────────────────────────────────────

async function captureSide(session, screen, route) {
  await session.call(path => (location.hash = `#${path}`), route)
  const settled = await session.call(pageSettle, { quietMs: 800, ready: screen.ready, timeoutMs: 20_000 })
  await session.call(pageFreeze)

  return settled
}

async function captureOnce(screen, route, sessions, selectors) {
  const settled = await Promise.all(sessions.map(s => captureSide(s, screen, route)))
  // Shoot both sides together so live rows and times match as closely as they can.
  const [shots, prints] = await Promise.all([
    Promise.all(sessions.map(s => s.send('Page.captureScreenshot', { format: 'png' }))),
    Promise.all(sessions.map(s => s.call(pageFingerprint, { minArea: MIN_REGION_AREA, selectors })))
  ])
  const [base, candidate] = prints.map((print, i) => (settled[i].ok ? print : settled[i]))
  const diff = await sessions[0].call(pageDiff, { a: shots[0].data, b: shots[1].data, channelTolerance: 24 })

  return { diff, findings: compareScreen(base, candidate, diff.ratio), shots }
}

async function captureScreen(screen, ctx, sessions, selectors, out) {
  const route = screen.route(ctx)
  log(`${screen.id}: opening #${route}`)
  let capture = await captureOnce(screen, route, sessions, selectors)
  const retried = capture.findings.length > 0

  // Live data (a row that settles, a list still scrolling into place) can differ for a moment.
  // A real change is still there a few seconds later; report the second look.
  if (retried) {
    log(`${screen.id}: differs, looking again`)
    await sleep(3000)
    capture = await captureOnce(screen, route, sessions, selectors)
  }

  const images = {
    base: `${screen.id}-base.png`,
    candidate: `${screen.id}-candidate.png`,
    diff: `${screen.id}-diff.png`
  }

  fs.writeFileSync(path.join(out, images.base), Buffer.from(capture.shots[0].data, 'base64'))
  fs.writeFileSync(path.join(out, images.candidate), Buffer.from(capture.shots[1].data, 'base64'))
  fs.writeFileSync(path.join(out, images.diff), Buffer.from(capture.diff.png, 'base64'))

  return {
    findings: capture.findings,
    id: screen.id,
    images,
    pixelRatio: capture.diff.ratio,
    retried,
    route,
    title: screen.title,
    verdict: verdict(capture.findings)
  }
}

const escapeHtml = text =>
  String(text).replace(/[&<>"]/g, ch => ({ '"': '&quot;', '&': '&amp;', '<': '&lt;', '>': '&gt;' })[ch])

function findingHtml(f) {
  const details = f.details
    ? `<details><summary>${f.details.length} selector(s)</summary><code>${f.details.map(escapeHtml).join('<br>')}</code></details>`
    : ''

  return `<li class="${f.severity}"><b>${f.severity}</b> ${escapeHtml(f.message)}${details}</li>`
}

function screenHtml(s) {
  const shots = ['base', 'candidate', 'diff']
    .map(k => `<figure><a href="${s.images[k]}"><img src="${s.images[k]}"></a><figcaption>${k}</figcaption></figure>`)
    .join('')
  const findings = s.findings.length ? s.findings.map(findingHtml).join('') : '<li class="same">No differences</li>'

  return `<section><h2>${escapeHtml(s.title)} <span class="${s.verdict}">${s.verdict}</span></h2>
    <p class="meta">#${escapeHtml(s.route)} · ${(s.pixelRatio * 100).toFixed(2)}% pixels changed</p>
    <ul>${findings}</ul><div class="shots">${shots}</div></section>`
}

export function reportHtml(report) {
  return `<!doctype html><meta charset="utf-8"><title>Visual check: ${report.verdict}</title>
<style>
  body { font: 14px/1.45 -apple-system, system-ui, sans-serif; margin: 24px; color: #1d1d1f; }
  h1 { font-size: 20px; } h2 { font-size: 16px; margin: 28px 0 4px; } .meta { color: #6e6e73; margin: 0 0 6px; }
  .same { color: #1a7f37; } .changed { color: #9a6700; } .broken { color: #cf222e; }
  h2 span { font-size: 12px; text-transform: uppercase; margin-left: 6px; }
  ul { padding-left: 18px; margin: 6px 0 10px; } li b { text-transform: uppercase; font-size: 11px; margin-right: 4px; }
  .shots { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
  figure { margin: 0; } img { width: 100%; border: 1px solid #d0d7de; border-radius: 6px; }
  figcaption { color: #6e6e73; font-size: 12px; text-align: center; } code { font-size: 12px; }
</style>
<h1>Visual check: <span class="${report.verdict}">${report.verdict}</span></h1>
<p class="meta">base ${escapeHtml(report.base.head)} · candidate ${escapeHtml(report.candidate.head)} ·
  ${report.forkCss.selectors} fork selectors from ${report.forkCss.files.length} CSS files · ${escapeHtml(report.finishedAt)}</p>
${report.screens.map(screenHtml).join('\n')}`
}

function defaultOut(root) {
  const common = git(root, ['rev-parse', '--path-format=absolute', '--git-common-dir'])

  return path.join(common, 'fork-sync', 'visual')
}

async function run(opts) {
  const out = opts.out ?? defaultOut(opts.candidate)
  const ctx = { sessionId: opts.session ?? pickSession() }
  const css = forkSelectors(opts.candidate, opts.upstream)
  const screens = opts.screens.filter(s => s.id !== 'chat' || ctx.sessionId)
  const roots = [opts.base, opts.candidate]
  const started = []

  fs.rmSync(out, { force: true, recursive: true })
  fs.mkdirSync(out, { recursive: true })

  try {
    for (const root of roots) {
      log(`starting a preview of ${root}`)
      started.push({ root, ...(await startPreview(root, opts.minutes)) })
    }

    const sessions = await Promise.all(started.map(preview => attach(preview)))
    const captured = []

    for (const screen of screens) {
      captured.push(await captureScreen(screen, ctx, sessions, css.selectors, out))
    }

    sessions.forEach(s => s.close())

    const report = {
      base: { head: git(opts.base, ['rev-parse', '--short', 'HEAD']), root: opts.base },
      candidate: { head: git(opts.candidate, ['rev-parse', '--short', 'HEAD']), root: opts.candidate },
      finishedAt: new Date().toISOString(),
      forkCss: { files: css.files, selectors: css.selectors.length },
      out,
      screens: captured,
      sessionId: ctx.sessionId,
      verdict: verdict(captured.flatMap(s => s.findings))
    }

    fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2))
    fs.writeFileSync(path.join(out, 'report.html'), reportHtml(report))

    return report
  } finally {
    for (const preview of opts.keep ? [] : started) {
      stopPreview(preview.root)
    }
  }
}

function summary(report) {
  return {
    html: path.join(report.out, 'report.html'),
    screens: Object.fromEntries(
      report.screens.map(s => [
        s.id,
        { findings: s.findings.map(f => `${f.severity}: ${f.message}`), verdict: s.verdict }
      ])
    ),
    verdict: report.verdict
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  run(parseArgs(process.argv.slice(2)))
    .then(report => {
      console.log(JSON.stringify(summary(report), null, 2))
      process.exit(report.verdict === 'broken' ? 3 : 0)
    })
    .catch(error => {
      console.error(error.stack ?? error.message)
      process.exit(1)
    })
}
