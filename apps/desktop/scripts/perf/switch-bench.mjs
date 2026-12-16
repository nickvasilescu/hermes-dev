#!/usr/bin/env node
// Chat-switch benchmark: cold first visits, warm revisits, transcript scroll, DOM/heap, against a
// running desktop renderer over CDP (normally the hidden production-built Hermes Preview.app that
// preview-bench.mjs starts). Reports click -> visible transcript per switch and whether the
// centered "loading session" spinner ever painted.
//
// Usage: node switch-bench.mjs --port <cdp> --sessions <id,id,...> [--match <urlSubstr>]
//          [--label name] [--out out.json] [--assert-no-spinner]
// Pick 4 local chats with long transcripts; the warm pass revisits them in a fixed order.

import fs from 'node:fs'

import { CDP, discoverTarget, sleep } from './lib/cdp.mjs'

const args = process.argv.slice(2)
const flag = (name, def = null) => {
  const i = args.indexOf(name)
  return i >= 0 && i + 1 < args.length ? args[i + 1] : def
}

const port = Number(flag('--port', '9334'))
const match = flag('--match', null)
const label = flag('--label', 'run')
const outFile = flag('--out', null)

const sessionIds = (flag('--sessions', process.env.HERMES_BENCH_SESSIONS || '') || '')
  .split(',')
  .map(s => s.trim())
  .filter(Boolean)

if (sessionIds.length < 2) {
  console.error(
    'switch-bench: pass --sessions <id,id,...> (at least 2 stored session ids; 4 long local chats is typical)'
  )
  process.exit(2)
}

const TARGET_SESSIONS = sessionIds.map((id, index) => ({ id, label: `s${index + 1}`, title: '' }))
const assertNoSpinner = args.includes('--assert-no-spinner')

const pct = (arr, p) => {
  if (!arr.length) return null
  const s = [...arr].sort((a, b) => a - b)
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))
  return Math.round(s[idx] * 10) / 10
}
const mean = arr => (arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : null)
const max = arr => (arr.length ? Math.round(Math.max(...arr) * 10) / 10 : null)

async function waitForAppReady(cdp, timeoutMs = 90000) {
  const start = Date.now()
  let lastState = null
  let reloaded = false
  while (Date.now() - start < timeoutMs) {
    const state = await cdp
      .eval(`(() => {
      const rows = document.querySelectorAll('[data-slot="row-button"], .portal-session-row, .portal-inbox-card').length;
      const hash = location.hash;
      const loading = document.querySelector('[data-slot="gateway-connecting-overlay"]') !== null;
      const hasComposer = document.querySelector('[data-slot="composer-dock"], [data-slot="composer-rich-input"]') !== null;
      const text = (document.body?.innerText || '').trim();
      const bodyLen = text.length;
      const loadFailed = text.includes('couldn’t load') || text.includes("couldn't load");
      return { rows, hash, loading, hasComposer, bodyLen, loadFailed, snippet: text.slice(0, 160), readyState: document.readyState, url: location.href };
    })()`)
      .catch(e => ({ err: e.message }))
    lastState = state
    if (state?.loadFailed && !reloaded && Date.now() - start > 2000) {
      reloaded = true
      console.error('[bench] detected load failure (Vite optimizer race?), reloading once...')
      await cdp.eval('location.reload()').catch(() => {})
      await sleep(2000)
      continue
    }
    if (state && !state.err && !state.loading && !state.loadFailed && (state.rows > 0 || state.hasComposer)) {
      if (state.rows > 0 || Date.now() - start > 25000) {
        return { waitedMs: Date.now() - start, ...state }
      }
    }
    await sleep(300)
  }
  const snippet = await cdp.eval(`(document.body?.innerText || '').slice(0, 400)`).catch(() => '')
  throw new Error(`Timed out waiting for app ready: ${JSON.stringify(lastState)} | text: ${snippet}`)
}

async function measureSwitch(cdp, session, opts = {}) {
  const { waitAfterVisibleMs = 1000, maxWaitMs = 10000, realisticPointer = false } = opts
  const sid = session.id
  const titleHint = session.title || ''
  const res = await cdp.eval(`(async () => {
    const sid = ${JSON.stringify(sid)};
    const titleHint = ${JSON.stringify(titleHint)};
    const waitAfterVisibleMs = ${waitAfterVisibleMs};
    const maxWaitMs = ${maxWaitMs};
    const realisticPointer = ${Boolean(realisticPointer)};

    const isShown = el => {
      if (!el || el.closest('[data-pane-hidden]')) return false;
      let cur = el;
      while (cur && cur !== document.body) {
        const cs = getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden') return false;
        cur = cur.parentElement;
      }
      return true;
    };

    const findVisibleChatSurface = () => {
      const surfaces = [...document.querySelectorAll('[data-chat-surface]')];
      for (const el of surfaces) {
        if (!el.closest('[data-pane-hidden]') && getComputedStyle(el).display !== 'none') return el;
      }
      return surfaces[0] || null;
    };

    const getVisibleState = () => {
      const surface = findVisibleChatSurface();
      const vp = surface
        ? [...surface.querySelectorAll('[data-slot="aui_thread-viewport"]')].find(el => !el.closest('[data-pane-hidden]')) || null
        : null;
      const scope = vp?.closest('[data-keep-alive-thread]') || surface;
      const switching = surface ? surface.hasAttribute('data-session-switching') : false;
      const vpVisible = vp ? getComputedStyle(vp).visibility !== 'hidden' : false;
      const msgEls = scope
        ? [...scope.querySelectorAll('[data-slot="aui_assistant-message-root"], [data-slot="aui_turn-pair"]')].filter(el => !el.closest('[data-pane-hidden]'))
        : [];
      const msgs = msgEls.length;
      const lastText = msgs ? (msgEls[msgs - 1].textContent || '').slice(0, 60) : '';
      const sh = vp ? vp.scrollHeight : 0;
      const st = vp ? Math.round(vp.scrollTop) : 0;
      return { surface, vp, switching, vpVisible, msgs, lastText, sh, st, hash: location.hash };
    };

    const before = getVisibleState();

    // Find sidebar row button by id or title match
    const findRow = () => {
      const buttons = [...document.querySelectorAll('[data-slot="row-button"], .portal-session-row')].filter(el => el.offsetParent !== null);
      if (titleHint) {
        const byTitle = buttons.find(b => (b.textContent || '').includes(titleHint));
        if (byTitle) return byTitle.querySelector('[data-slot="row-button"]') || byTitle;
      }
      return null;
    };

    const row = findRow();
    const triggerMethod = row ? 'sidebar-click' : 'hash-nav';

    const longTasks = [];
    let po = null;
    try {
      po = new PerformanceObserver(list => {
        for (const e of list.getEntries()) {
          longTasks.push({ start: e.startTime, dur: e.duration });
        }
      });
      po.observe({ entryTypes: ['longtask'] });
    } catch {}

    const frameDurs = [];
    let lastRaf = null;
    let rafActive = true;
    let t0 = 0;
    let tRoute = null;
    let tFirstDom = null;
    let tVisible = null;
    let tLastMutation = null;
    let prevMsgs = -1;
    let prevSh = -1;
    let sawDifferentContent = false;
    let spinnerPainted = false;

    // Check whether rAF fires (macOS app.hide() can pause vsync); fall back to 16ms timer if paused.
    const rafWorks = await new Promise(res => {
      let done = false;
      const t = setTimeout(() => { if (!done) { done = true; res(false); } }, 120);
      requestAnimationFrame(() => { if (!done) { done = true; clearTimeout(t); res(true); } });
    });
    const schedule = fn => rafWorks ? requestAnimationFrame(fn) : setTimeout(() => fn(performance.now()), 8);

    const finishPromise = new Promise(resolve => {
      const tick = now => {
        if (!rafActive) return;
        if (lastRaf !== null) frameDurs.push(now - lastRaf);
        lastRaf = now;

        const dt = now - t0;
        const st = getVisibleState();
        const spinner = document.querySelector('[data-slot="centered-thread-spinner"]');
        if (spinner && isShown(spinner)) spinnerPainted = true;
        const routeMatch = st.hash.includes(sid);
        if (routeMatch && tRoute === null) tRoute = dt;

        if (routeMatch) {
          if (st.msgs > 0 && (st.lastText !== before.lastText || st.vp !== before.vp || st.msgs !== before.msgs)) {
            sawDifferentContent = true;
          }
          const contentReady = st.msgs > 0 && (sawDifferentContent || before.msgs === 0);
          if (contentReady && tFirstDom === null) {
            tFirstDom = dt;
          }
          if (contentReady && !st.switching && st.vpVisible && tVisible === null) {
            tVisible = dt;
            tLastMutation = dt;
            prevMsgs = st.msgs;
            prevSh = st.sh;
          }
          if (tVisible !== null) {
            if (st.msgs !== prevMsgs || Math.abs(st.sh - prevSh) > 4) {
              tLastMutation = dt;
              prevMsgs = st.msgs;
              prevSh = st.sh;
            }
            if (dt - tVisible >= waitAfterVisibleMs) {
              rafActive = false;
              po?.disconnect();
              resolve({
                sid,
                rafWorks,
                triggerMethod,
                tRoute: tRoute !== null ? Math.round(tRoute * 10) / 10 : null,
                tFirstDom: tFirstDom !== null ? Math.round(tFirstDom * 10) / 10 : null,
                tVisible: Math.round(tVisible * 10) / 10,
                tSettled: Math.round((tLastMutation ?? tVisible) * 10) / 10,
                spinnerPainted,
                finalMsgs: st.msgs,
                finalScrollHeight: st.sh,
                longTasks: longTasks.filter(l => l.start >= t0 - 5).map(l => Math.round(l.dur * 10) / 10),
                frameDurs: frameDurs.map(d => Math.round(d * 10) / 10)
              });
              return;
            }
          }
        }

        if (dt >= maxWaitMs) {
          rafActive = false;
          po?.disconnect();
          resolve({
            sid,
            rafWorks,
            triggerMethod,
            timedOut: true,
            tRoute,
            tFirstDom,
            tVisible,
            tSettled: tLastMutation,
            spinnerPainted,
            finalMsgs: st.msgs,
            switching: st.switching,
            vpVisible: st.vpVisible,
            hash: st.hash,
            longTasks: longTasks.filter(l => l.start >= t0 - 5).map(l => Math.round(l.dur * 10) / 10),
            frameDurs: frameDurs.map(d => Math.round(d * 10) / 10)
          });
          return;
        }
        schedule(tick);
      };

      if (realisticPointer && row) {
        row.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, button: 0, pointerType: 'mouse' }));
        setTimeout(() => {
          t0 = performance.now();
          lastRaf = t0;
          row.click();
          schedule(tick);
        }, 70);
      } else {
        t0 = performance.now();
        lastRaf = t0;
        if (row) {
          row.click();
        } else {
          location.hash = '#/' + sid;
        }
        schedule(tick);
      }
    });

    return await finishPromise;
  })()`)

  const lts = res.longTasks ?? []
  return {
    sid: res.sid,
    triggerMethod: res.triggerMethod,
    timedOut: Boolean(res.timedOut),
    tRouteMs: res.tRoute,
    tFirstDomMs: res.tFirstDom,
    tVisibleMs: res.tVisible,
    tSettledMs: res.tSettled,
    spinnerPainted: Boolean(res.spinnerPainted),
    finalMsgs: res.finalMsgs,
    longTaskCount: lts.length,
    longTaskMaxMs: lts.length ? Math.max(...lts) : 0,
    longTaskTotalMs: Math.round(lts.reduce((a, b) => a + b, 0) * 10) / 10,
    frameP95Ms: pct(res.frameDurs ?? [], 95),
    frameMaxMs: max(res.frameDurs ?? [])
  }
}

async function measureScroll(cdp) {
  const res = await cdp.eval(`(async () => {
    const surfaces = [...document.querySelectorAll('[data-chat-surface]')];
    const surface = surfaces.find(el => !el.closest('[data-pane-hidden]') && getComputedStyle(el).display !== 'none') || surfaces[0];
    const vp = surface
      ? [...surface.querySelectorAll('[data-slot="aui_thread-viewport"]')].find(el => !el.closest('[data-pane-hidden]'))
      : null;
    if (!vp) return { error: 'no viewport' };

    const longTasks = [];
    let po = null;
    try {
      po = new PerformanceObserver(list => {
        for (const e of list.getEntries()) longTasks.push(e.duration);
      });
      po.observe({ entryTypes: ['longtask'] });
    } catch {}

    const frameDurs = [];
    let last = performance.now();
    const steps = 40;
    const stepPx = Math.max(80, Math.floor((vp.scrollHeight - vp.clientHeight) / (steps + 2)));

    const rafWorks = await new Promise(res => {
      let done = false;
      const t = setTimeout(() => { if (!done) { done = true; res(false); } }, 120);
      requestAnimationFrame(() => { if (!done) { done = true; clearTimeout(t); res(true); } });
    });
    const schedule = fn => rafWorks ? requestAnimationFrame(fn) : setTimeout(() => fn(performance.now()), 16);

    await new Promise(resolve => {
      let i = 0;
      const tick = now => {
        frameDurs.push(now - last);
        last = now;
        if (i < steps) {
          vp.scrollTop = Math.max(0, vp.scrollTop - stepPx);
          i++;
          schedule(tick);
        } else {
          po?.disconnect();
          resolve();
        }
      };
      schedule(tick);
    });

    return {
      steps,
      scrollHeight: vp.scrollHeight,
      frameDurs: frameDurs.slice(1).map(d => Math.round(d * 10) / 10),
      longTasks: longTasks.map(d => Math.round(d * 10) / 10)
    };
  })()`)

  return {
    scrollHeight: res.scrollHeight,
    frameP50Ms: pct(res.frameDurs ?? [], 50),
    frameP95Ms: pct(res.frameDurs ?? [], 95),
    frameMaxMs: max(res.frameDurs ?? []),
    longTaskCount: (res.longTasks ?? []).length,
    longTaskMaxMs: res.longTasks?.length ? Math.max(...res.longTasks) : 0
  }
}

async function measureDomAndHeap(cdp) {
  return cdp.eval(`(() => {
    const mem = performance.memory;
    const nav = performance.getEntriesByType('navigation')[0];
    return {
      url: location.href,
      domNodes: document.querySelectorAll('*').length,
      chatSurfaces: document.querySelectorAll('[data-chat-surface]').length,
      visibleChatSurfaces: [...document.querySelectorAll('[data-chat-surface]')].filter(el => getComputedStyle(el).display !== 'none' && el.offsetParent !== null).length,
      usedHeapMB: mem ? Math.round((mem.usedJSHeapSize / 1048576) * 10) / 10 : null,
      totalHeapMB: mem ? Math.round((mem.totalJSHeapSize / 1048576) * 10) / 10 : null,
      domInteractiveMs: nav ? Math.round(nav.domInteractive) : null,
      domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd) : null,
      loadEventMs: nav ? Math.round(nav.loadEventEnd) : null,
      hasDevProbe: Boolean(window.__RENDER_COUNTS__)
    };
  })()`)
}

const target = await discoverTarget({ port, match: match ?? undefined, timeoutMs: 45000 })
const cdp = await CDP.open(target.webSocketDebuggerUrl)
await cdp.send('Runtime.enable')
const consoleErrors = []
cdp.on('Runtime.exceptionThrown', p =>
  consoleErrors.push(p?.exceptionDetails?.exception?.description || p?.exceptionDetails?.text || 'exception')
)
cdp.on('Runtime.consoleAPICalled', p => {
  if (p.type === 'error') consoleErrors.push((p.args || []).map(a => a.value ?? a.description ?? '').join(' '))
})

let ready
try {
  ready = await waitForAppReady(cdp)
} catch (err) {
  if (consoleErrors.length) console.error('[consoleErrors]', consoleErrors.slice(0, 10))
  throw err
}
console.error('[bench] app ready:', JSON.stringify(ready))
const bootSnapshot = await measureDomAndHeap(cdp)
console.error('[bench] boot snapshot:', JSON.stringify(bootSnapshot))

// 1. Cold first visits
const cold = []
for (const s of TARGET_SESSIONS) {
  const r = await measureSwitch(cdp, s, { waitAfterVisibleMs: 1000 })
  console.error(`[bench] cold ${s.label}:`, JSON.stringify(r))
  cold.push({ label: s.label, ...r })
  await sleep(300)
}

// 2. Warm revisits, never starting on the chat the cold pass ended on (4 chats: 3,2,4,3,2,1).
const down = from => Array.from({ length: from + 1 }, (_, i) => TARGET_SESSIONS[from - i])
const warmOrder = [
  ...down(TARGET_SESSIONS.length - 2).slice(0, -1),
  TARGET_SESSIONS.at(-1),
  ...down(TARGET_SESSIONS.length - 2)
]
const warm = []
for (const s of warmOrder) {
  const r = await measureSwitch(cdp, s, { waitAfterVisibleMs: 900 })
  console.error(`[bench] warm ${s.label}:`, JSON.stringify(r))
  warm.push({ label: s.label, ...r })
  await sleep(250)
}

// 3. Scroll frames on the last (typically longest) chat
await measureSwitch(cdp, TARGET_SESSIONS.at(-1), { waitAfterVisibleMs: 600 })
const scroll = await measureScroll(cdp)
console.error('[bench] scroll:', JSON.stringify(scroll))

const afterSnapshot = await measureDomAndHeap(cdp)
cdp.close()

const summary = {
  label,
  capturedAt: new Date().toISOString(),
  boot: { ...bootSnapshot, sidebarReadyWaitedMs: ready.waitedMs, sidebarRows: ready.rows },
  coldSummary: {
    visibleMeanMs: mean(cold.map(r => r.tVisibleMs).filter(v => v != null)),
    visibleP95Ms: pct(
      cold.map(r => r.tVisibleMs).filter(v => v != null),
      95
    ),
    settledMeanMs: mean(cold.map(r => r.tSettledMs).filter(v => v != null)),
    settledP95Ms: pct(
      cold.map(r => r.tSettledMs).filter(v => v != null),
      95
    ),
    spinnerPaintedCount: cold.filter(r => r.spinnerPainted).length,
    longTaskMaxMs: max(cold.map(r => r.longTaskMaxMs)),
    longTaskTotalMeanMs: mean(cold.map(r => r.longTaskTotalMs)),
    frameMaxMs: max(cold.map(r => r.frameMaxMs).filter(v => v != null))
  },
  warmSummary: {
    visibleMeanMs: mean(warm.map(r => r.tVisibleMs).filter(v => v != null)),
    visibleP95Ms: pct(
      warm.map(r => r.tVisibleMs).filter(v => v != null),
      95
    ),
    settledMeanMs: mean(warm.map(r => r.tSettledMs).filter(v => v != null)),
    settledP95Ms: pct(
      warm.map(r => r.tSettledMs).filter(v => v != null),
      95
    ),
    spinnerPaintedCount: warm.filter(r => r.spinnerPainted).length,
    longTaskMaxMs: max(warm.map(r => r.longTaskMaxMs)),
    longTaskTotalMeanMs: mean(warm.map(r => r.longTaskTotalMs)),
    frameMaxMs: max(warm.map(r => r.frameMaxMs).filter(v => v != null))
  },
  scroll,
  after: afterSnapshot,
  cold,
  warm
}

if (outFile) {
  fs.writeFileSync(outFile, `${JSON.stringify(summary, null, 2)}\n`)
}

console.log(JSON.stringify(summary, null, 2))

if (assertNoSpinner && summary.coldSummary.spinnerPaintedCount + summary.warmSummary.spinnerPaintedCount > 0) {
  console.error('switch-bench: the centered loading spinner painted during a switch')
  process.exitCode = 1
}
