#!/usr/bin/env node
// Runs switch-bench.mjs against a hidden, production-built Hermes Preview.app for one worktree, or
// alternates two worktrees (A, B, A, B, ...) on this machine for an A/B comparison, one preview at
// a time. The preview keeps vsync alive (HERMES_PREVIEW_KEEP_VSYNC=1): a hidden window gets no
// requestAnimationFrame, so rAF-paced code (scroll settle, the switch mask) would only finish on
// its timeouts and every number would measure throttling instead of the app.
//
// Usage (from the repo root):
//   node apps/desktop/scripts/perf/preview-bench.mjs --sessions <id,id,...> [--worktree <path>]
//        [--compare <path>] [--rounds 2] [--out-dir <dir>] [--assert-no-spinner]
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(here, '../../../..')
const devApp = path.join(repoRoot, 'scripts/fork/dev-app.mjs')
const switchBench = path.join(here, 'switch-bench.mjs')

const args = process.argv.slice(2)
const flag = (name, def = null) => {
  const i = args.indexOf(name)

  return i >= 0 && i + 1 < args.length ? args[i + 1] : def
}

const sessions = flag('--sessions', process.env.HERMES_BENCH_SESSIONS || '')
const worktreeA = path.resolve(flag('--worktree', repoRoot))
const worktreeB = flag('--compare', null) ? path.resolve(flag('--compare')) : null
const rounds = Math.max(1, Number(flag('--rounds', worktreeB ? '2' : '1')))
const outDir = path.resolve(flag('--out-dir', path.join(os.tmpdir(), 'hermes-switch-bench')))
const assertNoSpinner = args.includes('--assert-no-spinner')

if (!sessions) {
  console.error('preview-bench: pass --sessions <id,id,...> (or HERMES_BENCH_SESSIONS)')
  process.exit(2)
}

fs.mkdirSync(outDir, { recursive: true })

const env = { ...process.env, HERMES_PREVIEW_KEEP_VSYNC: '1' }

function runOnce(worktree, label) {
  const preview = JSON.parse(
    (raw => raw.slice(raw.indexOf('{')))(
      execFileSync(process.execPath, [devApp, 'preview', worktree, '--minutes', '10'], {
        encoding: 'utf8',
        env,
        timeout: 300_000
      })
    )
  )

  const out = path.join(outDir, `${label}.json`)

  try {
    const benchArgs = [
      switchBench,
      '--port',
      String(preview.cdp),
      '--sessions',
      sessions,
      '--label',
      label,
      '--out',
      out
    ]
    benchArgs.push('--match', preview.vite ? `127.0.0.1:${preview.vite}` : 'index.html')

    if (assertNoSpinner) {
      benchArgs.push('--assert-no-spinner')
    }

    execFileSync(process.execPath, benchArgs, { env, stdio: ['ignore', 'ignore', 'inherit'], timeout: 300_000 })
  } finally {
    execFileSync(process.execPath, [devApp, 'preview-stop', worktree], { stdio: 'ignore', timeout: 30_000 })
  }

  return JSON.parse(fs.readFileSync(out, 'utf8'))
}

const median = values => {
  const sorted = values.filter(v => typeof v === 'number').sort((a, b) => a - b)

  return sorted.length ? sorted[Math.floor((sorted.length - 1) / 2)] : null
}

function summarize(runs) {
  const pick = (part, key) => median(runs.map(run => run[part]?.[key]))

  return {
    coldVisibleMeanMs: pick('coldSummary', 'visibleMeanMs'),
    coldVisibleP95Ms: pick('coldSummary', 'visibleP95Ms'),
    warmVisibleMeanMs: pick('warmSummary', 'visibleMeanMs'),
    warmVisibleP95Ms: pick('warmSummary', 'visibleP95Ms'),
    warmLongTaskMaxMs: pick('warmSummary', 'longTaskMaxMs'),
    scrollFrameP95Ms: pick('scroll', 'frameP95Ms'),
    spinnerPainted: runs.reduce(
      (total, run) => total + (run.coldSummary?.spinnerPaintedCount ?? 0) + (run.warmSummary?.spinnerPaintedCount ?? 0),
      0
    ),
    runs: runs.length
  }
}

const results = { a: [], b: [] }

for (let round = 1; round <= rounds; round += 1) {
  results.a.push(runOnce(worktreeA, `a-${round}`))

  if (worktreeB) {
    results.b.push(runOnce(worktreeB, `b-${round}`))
  }
}

const report = {
  a: { worktree: worktreeA, ...summarize(results.a) },
  ...(worktreeB ? { b: { worktree: worktreeB, ...summarize(results.b) } } : {}),
  outDir
}

console.log(JSON.stringify(report, null, 2))

if (assertNoSpinner && (report.a.spinnerPainted || report.b?.spinnerPainted)) {
  process.exitCode = 1
}
