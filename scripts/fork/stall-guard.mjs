// Fork-only (FORK.md): run a test runner whose workers can wedge.
//
// Vitest's own timeouts can't stop a worker that blocks its event loop, and the runner then waits
// for it until the overall deadline. When the runner prints nothing for `stallMs` (no test file
// finished), kill its child processes matching `stuckPattern`: the runner reports their files as
// failed and finishes. With no such child left to kill, stop the runner itself.
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

export function runGuarded(cmd, args, { cwd, logFile, stallMs, stuckPattern, timeoutMs }) {
  return new Promise(resolve => {
    const out = []
    const note = text => out.push(`\n[stall-guard] ${text}\n`)
    const child = spawn(cmd, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    let quiet = null
    let done = false

    const onStall = () => {
      const killed = spawnSync('pkill', ['-KILL', '-P', String(child.pid), '-f', stuckPattern]).status === 0

      note(`no output for ${stallMs / 1000}s: ${killed ? 'killed the stuck workers' : 'no worker left, stopping'}`)

      if (!killed) {
        child.kill('SIGKILL')
      }

      arm()
    }

    const arm = () => {
      clearTimeout(quiet)
      quiet = setTimeout(onStall, stallMs)
    }

    const deadline = setTimeout(() => {
      note(`still running after ${timeoutMs / 1000}s: stopping`)
      child.kill('SIGKILL')
    }, timeoutMs)

    const finish = status => {
      if (done) {
        return
      }

      done = true
      clearTimeout(quiet)
      clearTimeout(deadline)
      fs.writeFileSync(logFile, `$ ${cmd} ${args.join(' ')}\n${out.join('')}`)
      resolve({ ok: status === 0, status })
    }

    const onData = chunk => {
      out.push(chunk.toString())
      arm()
    }

    child.stdout.on('data', onData)
    child.stderr.on('data', onData)
    child.on('error', error => {
      note(error.message)
      finish(null)
    })
    child.on('close', finish)
    arm()
  })
}

// Test files that failed in a Vitest JSON report, relative to `cwd`. A file whose worker the guard
// killed reads "passed" there, with the test it never finished left "pending": that counts too.
export function failedTestFiles(report, cwd) {
  return report.testResults
    .filter(result => result.status !== 'passed' || result.assertionResults.some(test => test.status === 'pending'))
    .map(result => path.relative(cwd, result.name))
    .sort()
}
