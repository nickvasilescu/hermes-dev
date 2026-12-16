import { execFile, spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify, stripVTControlCharacters } from 'node:util'
import { fileURLToPath } from 'node:url'
import { providerProxy } from './runner-proxy.mjs'

const exec = promisify(execFile)
const gitEnv = {
  PATH: '/usr/bin:/bin',
  HOME: '/nonexistent',
  LANG: 'C.UTF-8',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_ALLOW_PROTOCOL: '',
  GIT_TERMINAL_PROMPT: '0'
}

// Only trusted repo administration runs outside the namespace. In particular,
// never check out, diff or even refresh a worker-controlled file on the host.
async function git(cwd, ...args) {
  const { stdout } = await exec(
    '/usr/bin/git',
    ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'gc.auto=0', ...args],
    { cwd, env: gitEnv, timeout: 30_000 }
  )
  return stdout.trimEnd()
}

const isolation = [
  '--unshare-user',
  '--unshare-all',
  '--disable-userns',
  '--die-with-parent',
  '--cap-drop',
  'ALL',
  '--ro-bind',
  '/usr/bin',
  '/usr/bin',
  '--ro-bind',
  '/usr/lib',
  '/usr/lib',
  '--ro-bind-try',
  '/usr/lib64',
  '/usr/lib64',
  '--symlink',
  'usr/bin',
  '/bin',
  '--symlink',
  'usr/lib',
  '/lib',
  '--symlink',
  'usr/lib64',
  '/lib64',
  '--dev',
  '/dev',
  '--proc',
  '/proc',
  '--tmpfs',
  // no-tmp: ok — private mount destination in Bubblewrap, never the host's scratch directory.
  '/tmp',
  '--tmpfs',
  '/home/worker'
]

function canonical(dir) {
  if (!path.isAbsolute(dir) || fs.realpathSync.native(dir) !== dir || !fs.statSync(dir).isDirectory()) {
    throw new Error('Invalid directory')
  }
  return dir
}

function jobRoot(stateDir, id) {
  if (typeof id !== 'string' || !/^[a-f0-9]{24}$/.test(id)) throw new Error('Invalid job')
  return path.join(canonical(stateDir), 'worktrees', id)
}

function mount(tree, writable, dest = '/work', localGit = false) {
  if (!fs.lstatSync(path.join(canonical(tree), '.git')).isFile()) throw new Error('Invalid worktree')
  const shadow = localGit ? ['--ro-bind-data', '3'] : ['--ro-bind', '/dev/null']
  return [writable ? '--bind' : '--ro-bind', tree, dest, ...shadow, `${dest}/.git`]
}

const outputLimit = 131072

// Drain pipes to EOF so an output cap neither hides a Git error nor
// causes SIGPIPE. Never send a split name or line to the redactor.
async function prefix(stream, limit, separator = '\n') {
  const buffer = Buffer.alloc(limit + 1)
  let size = 0
  for await (const chunk of stream) size += chunk.copy(buffer, size)
  const truncated = size > limit
  const end = truncated ? buffer.lastIndexOf(separator, limit - 1) + 1 : size
  return { text: buffer.toString('utf8', 0, end), truncated }
}

async function statusTail(stream) {
  let output = ''
  stream.setEncoding('utf8')
  for await (const chunk of stream) output = (output + chunk).slice(-outputLimit - 1)
  if (output.length <= outputLimit) return output
  const end = output.indexOf('\n')
  return end < 0 ? '' : output.slice(end + 1)
}

const offlineOptions = { env: gitEnv, detached: true, timeout: 30_000, killSignal: 'SIGKILL' }

// Require both successful exit and explicit completion on a separate pipe.
// In particular, a silent launcher is not evidence of a clean tree.
async function offlineExit(child, control) {
  control?.track(child)
  const exit = new Promise((resolve, reject) => {
    child.on('error', reject)
    child.stdin?.on('error', reject)
    child.on('close', code => (code === 0 ? resolve() : reject(new Error('Offline operation failed'))))
  })
  const [, verdict] = await Promise.all([exit, prefix(child.stdio[3], 2)])
  if (verdict.truncated || verdict.text !== 'ok') throw new Error('Offline operation incomplete')
}

// Keep the verifier separate from Git and the CLI. No object store, writable
// worktree, network socket, credentials in argv/env, or worker-controlled code.
function scanHandoff(config, worktree, control) {
  const child = spawn(
    config.bwrap,
    [
      ...isolation,
      ...mount(worktree, false),
      '--ro-bind',
      process.execPath,
      '/usr/local/bin/node',
      '--ro-bind',
      fileURLToPath(new URL('./runner-scan.mjs', import.meta.url)),
      '/scan.mjs',
      '--remount-ro',
      '/',
      '--chdir',
      '/',
      '--',
      '/usr/local/bin/node',
      '/scan.mjs'
    ],
    { ...offlineOptions, stdio: ['pipe', 'ignore', 'ignore', 'pipe'] }
  )
  const exit = offlineExit(child, control)
  child.stdin.end(JSON.stringify(credentials(config.workers)))
  return exit
}

// This Git instance has a private index and no project or user config. Only
// fixed, offline plumbing (never a model CLI) gets the read-only object store.
async function offline(
  bwrap,
  tree,
  { objects, oid },
  script,
  { writable = false, previous, control, inspect = false } = {}
) {
  const child = spawn(
    bwrap,
    [
      ...isolation,
      ...mount(tree, writable),
      '--ro-bind',
      canonical(objects),
      '/objects',
      ...(previous ? mount(previous.worktree, false, '/before') : []),
      '--remount-ro',
      '/',
      '--chdir',
      '/work',
      '--',
      '/bin/sh',
      '-ec',
      `
      # Git may skip unreadable paths and exit zero. Any inspection diagnostic
      # invalidates the exact 'ok' verdict on the bounded, drained control pipe.
      ${inspect ? 'exec 2>&3' : ''}
      # no-tmp: ok — offline Git initializes its index inside the isolated tmpfs.
      git init -q --template= -b "$2" /tmp/repo
      # no-tmp: ok — point Git at the sandbox index, not the original worktree metadata.
      export GIT_DIR=/tmp/repo/.git GIT_WORK_TREE=/work GIT_ALTERNATE_OBJECT_DIRECTORIES=/objects
      git update-ref HEAD "$1"
      git read-tree HEAD
      if test -d /before; then (cd /before && GIT_WORK_TREE=/before git add -A -- .); fi
      ${script}
      printf ok >&3
    `,
      'git',
      oid,
      `personas/${path.basename(path.dirname(tree))}`
    ],
    { ...offlineOptions, stdio: ['ignore', 'pipe', 'ignore', 'pipe', inspect ? 'pipe' : 'ignore'] }
  )
  const [, result] = await Promise.all([
    offlineExit(child, control),
    inspect ? Promise.all([prefix(child.stdio[4], 32768, '\0'), prefix(child.stdout, 65536)]) : statusTail(child.stdout)
  ])
  return result
}

async function projectRoot(project) {
  const repo = canonical(project.path)
  const dotGit = path.join(repo, '.git')
  const marker = fs.lstatSync(dotGit)
  if (marker.isFile()) {
    // Linked worktrees have a reciprocal pointer. Do not follow an arbitrary
    // gitfile into a repository outside the configured project.
    const metadata = canonical(await git(repo, 'rev-parse', '--absolute-git-dir'))
    const backlink = path.join(metadata, 'gitdir')
    if (!fs.lstatSync(backlink).isFile() || fs.readFileSync(backlink, 'utf8').trimEnd() !== dotGit) {
      throw new Error('Invalid worktree link')
    }
  } else if (!marker.isDirectory()) throw new Error('Invalid repository marker')
  if ((await git(repo, 'rev-parse', '--show-toplevel')) !== repo) throw new Error('Invalid repo')
  return repo
}

async function prepare(config, project, job, control) {
  const { stateDir, bwrap } = config
  const previous = job.baseJobId != null ? savedTree(config, project, job.baseJobId) : null
  if (previous) {
    await scanHandoff(config, previous.worktree, control)
    await control.checkpoint()
  }
  const repo = await projectRoot(project)
  const objects = await git(repo, 'rev-parse', '--path-format=absolute', '--git-path', 'objects')
  const oid = previous?.oid ?? (await git(repo, 'rev-parse', '--verify', 'HEAD^{commit}'))
  await control.checkpoint()
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  const root = jobRoot(stateDir, job.id)
  fs.mkdirSync(path.dirname(root), { recursive: true, mode: 0o700 })
  canonical(path.dirname(root))
  fs.mkdirSync(root, { mode: 0o700 })
  const worktree = path.join(root, 'work')
  const branch = `personas/${job.id}`
  let created = false
  try {
    await git(repo, 'worktree', 'add', '--no-checkout', '-b', branch, worktree, oid)
    created = true
    await git(worktree, 'read-tree', 'HEAD')
    await control.checkpoint()
    await offline(bwrap, worktree, { objects, oid }, 'git checkout-index --all', { writable: true, previous, control })
    await control.checkpoint()
    // Git attributes can transform bytes at checkout. Verify what will actually
    // be handed off before publishing the worktree or starting a successor.
    if (previous) {
      await scanHandoff(config, worktree, control)
      await control.checkpoint()
    }
    fs.writeFileSync(path.join(root, 'base.json'), JSON.stringify({ repo, objects, oid }), { flag: 'wx', mode: 0o600 })
    return { worktree, branch, objects, oid }
  } catch (error) {
    // Roll back setup only. Once handed to a worker, even failed/stopped
    // trees are review artifacts and must never be pruned automatically.
    if (created) {
      await git(repo, 'worktree', 'remove', '--force', worktree)
      await git(repo, 'update-ref', '-d', `refs/heads/${branch}`, oid)
    }
    fs.rmdirSync(root)
    throw error
  }
}

function savedTree(config, project, id) {
  const root = canonical(jobRoot(config.stateDir, id))
  const file = path.join(root, 'base.json')
  if (!fs.lstatSync(file).isFile()) throw new Error('Invalid metadata')
  const base = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (base.repo !== canonical(project.path)) throw new Error('Project mismatch')
  return { ...base, worktree: path.join(root, 'work') }
}

async function inspectTree(config, job) {
  const project = config.projects.find(p => p.id === job.project)
  const tree = savedTree(config, project, job.id)
  if (tree.worktree !== job.worktree) throw new Error('Invalid worktree')
  // Intent-to-add makes new files visible without staging or hashing them.
  const [names, patch] = await offline(
    config.bwrap,
    tree.worktree,
    tree,
    `
    # Suppress line-ending conversion warnings at the source rather than parsing stderr.
    git -c core.safecrlf=false add -N -- .
    diff() {
      git -c core.safecrlf=false diff --no-ext-diff --no-textconv --no-renames --ignore-submodules=all "$@" HEAD --
    }
    diff --name-only -z >&4
    diff
  `,
    { inspect: true }
  )
  const files = names.text.split('\0').filter(Boolean)
  let diff = patch.text
  if (patch.truncated) diff += '[diff truncated]'
  if (names.truncated || files.length > 500) diff += '\n[file list truncated]'
  return { files: files.slice(0, 500), diff }
}

const keys = {
  check: [],
  codex: ['CODEX_API_KEY', 'OPENAI_API_KEY'],
  claude: ['ANTHROPIC_API_KEY'],
  gemini: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
  grok: ['XAI_API_KEY'],
  hermes: ['OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'XAI_API_KEY'],
  opencode: ['OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'ANTHROPIC_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY']
}

function installation({ kind, bin, models, env = {} }) {
  if (
    !env ||
    typeof env !== 'object' ||
    !Array.isArray(models) ||
    models.some(m => typeof m !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:+\/-]{0,119}$/.test(m))
  )
    return null
  if (
    !Object.hasOwn(keys, kind) ||
    Object.entries(env).some(([k, v]) => !keys[kind].includes(k) || typeof v !== 'string' || !/^[!-~]{1,4096}$/.test(v))
  )
    return null
  if (kind === 'check') return bin === '/usr/bin/git' && !models.length ? {} : null
  if (typeof bin !== 'string' || !path.isAbsolute(bin)) return null
  try {
    const real = fs.realpathSync.native(bin)
    if (!fs.statSync(real).isFile()) return null
    fs.accessSync(real, fs.constants.X_OK)
    // A standalone executable, or exactly its installed npm package (not
    // its bin directory, the global modules tree, /opt, or the user's home).
    const pkg = real.match(/^\/usr\/(?:local\/)?lib\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0]
    return pkg ? { source: pkg, dest: pkg, bin: real } : { source: real, dest: '/cli', bin: '/cli' }
  } catch {
    return null
  }
}

function credentials(workers) {
  return workers.flatMap(w => Object.values(w.env ?? {})).filter(v => typeof v === 'string' && v)
}

function redactor(workers, model) {
  const secrets = credentials(workers)
  if (model) secrets.push(model)
  secrets.sort((a, b) => b.length - a.length)
  return text => {
    text = stripVTControlCharacters(text)
    for (const key of secrets) text = text.replaceAll(key, '[redacted]')
    return text
  }
}

function streamOutput(stream, emit) {
  // Credentials cannot contain LF. Discard an oversized line through LF or
  // EOF rather than keeping an unredactable suffix. Batch writes per read.
  let pending = ''
  stream.setEncoding('utf8')
  stream.on('data', text => {
    const lines = text.split('\n')
    let output = ''
    for (const [i, part] of lines.entries()) {
      if (pending !== null) pending = pending.length + part.length > outputLimit ? null : pending + part
      if (i < lines.length - 1) {
        output += (pending ?? '[line truncated]') + '\n'
        pending = ''
      }
    }
    if (output) emit(output)
  })
  stream.on('end', () => {
    if (pending !== '') emit(pending ?? '[line truncated]')
  })
}

// Only signal the still-owned group. Detached establishes a new session;
// bwrap's PID namespace tears down even descendants that create a new group.
function controller() {
  let active, paused, wake, reason
  function signal(name) {
    if (!active?.pid || active.exitCode != null || active.signalCode != null) return
    try {
      process.kill(-active.pid, name)
    } catch (error) {
      if (error.code !== 'ESRCH') throw error
    }
  }
  return {
    pause() {
      paused = true
      signal('SIGSTOP')
    },
    resume() {
      paused = false
      signal('SIGCONT')
      wake?.()
    },
    stop(message = 'Job stopped') {
      reason ??= message
      signal('SIGKILL')
      wake?.()
    },
    track(child) {
      active = child
      child.once('exit', () => {
        active = null
      })
      if (reason) signal('SIGKILL')
      else if (paused) signal('SIGSTOP')
    },
    async checkpoint() {
      while (paused && !reason)
        await new Promise(resolve => {
          wake = resolve
        })
      if (reason) throw new Error(reason)
    },
    get reason() {
      return reason
    }
  }
}

function runCLI(bwrap, tree, cli, worker, job, emit, control, proxy) {
  const args = [
    ...isolation,
    ...mount(tree.worktree, true, '/work', true),
    '--ro-bind',
    proxy.socket,
    '/provider.sock',
    '--ro-bind',
    cli.source,
    cli.dest,
    '--ro-bind',
    process.execPath,
    '/usr/local/bin/node',
    '--ro-bind',
    fileURLToPath(new URL('./runner-entry.mjs', import.meta.url)),
    '/entry.mjs',
    '--ro-bind',
    '/etc/ssl/certs/ca-certificates.crt',
    '/etc/ssl/certs/ca-certificates.crt',
    '--remount-ro',
    '/',
    '--chdir',
    '/work',
    '--',
    '/usr/local/bin/node',
    '/entry.mjs',
    worker.kind,
    cli.bin
  ]
  const env = {
    ...gitEnv,
    HOME: '/home/worker',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    // no-tmp: ok — the worker must use its private tmpfs, not inherit a host path.
    TMPDIR: '/tmp',
    SSL_CERT_FILE: '/etc/ssl/certs/ca-certificates.crt',
    WORKER_MODEL: job.model,
    ...worker.env
  }
  const child = spawn(bwrap, args, { env, detached: true, stdio: ['pipe', 'pipe', 'pipe', 'pipe'] })
  control.track(child)
  return new Promise(resolve => {
    child.stdin.on('error', () => {}) // EPIPE if the CLI fails before reading stdin.
    child.stdio[3].on('error', () => {})
    // no-tmp: ok — this Git pointer is only resolved inside the worker's mount namespace.
    child.stdio[3].end('gitdir: /tmp/repo/.git\n')
    child.stdin.end(job.prompt)
    streamOutput(child.stdout, emit)
    streamOutput(child.stderr, emit)
    child.on('error', () => resolve({ error: 'Could not start the isolated CLI' }))
    child.on('close', code => resolve(code === 0 ? {} : { error: `CLI exited ${code ?? 'unexpectedly'}` }))
  })
}

function sandboxReady(bwrap) {
  if (process.platform !== 'linux' || typeof bwrap !== 'string' || !path.isAbsolute(bwrap)) return false
  const probe = spawnSync(
    bwrap,
    [...isolation, '--', '/bin/sh', '-ec', 'git --version >/dev/null; readlink /proc/self/ns/net'],
    { env: gitEnv, timeout: 3_000, encoding: 'utf8' }
  )
  return (
    probe.status === 0 &&
    /^net:\[\d+\]\n$/.test(probe.stdout) &&
    probe.stdout.trim() !== fs.readlinkSync('/proc/self/ns/net')
  )
}

export function createRunner(config) {
  const { workers, projects, bwrap } = config
  const ready = sandboxReady(bwrap)

  function catalog() {
    return workers.map(worker => {
      const { id, name, models } = worker
      const available = ready && Boolean(installation(worker))
      const reason = ready ? 'Worker not installed or invalid configuration' : 'Linux sandbox unavailable'
      return { id, name, models, available, ...(!available && { reason }) }
    })
  }

  function start(job, emit) {
    const control = controller()
    const timer = setTimeout(() => control.stop('Job timed out'), config.timeoutMs ?? 1_800_000)
    const done = (async () => {
      await Promise.resolve()
      await control.checkpoint()
      const worker = workers.find(w => w.id === job.worker)
      const cli = ready && worker && installation(worker)
      if (!cli || (job.model && !worker.models.includes(job.model))) return { error: 'Worker unavailable' }
      const project = projects.find(p => p.id === job.project)
      const tree = await prepare(config, project, job, control)
      const mask = redactor(workers, job.model)
      const report = text => {
        try {
          emit({ output: mask(text) })
        } catch {
          control.stop('Unable to record output')
        }
      }
      emit({ worktree: tree.worktree, branch: tree.branch })
      await control.checkpoint()
      if (worker.kind !== 'check') {
        const proxy = await providerProxy(path.dirname(tree.worktree), worker.env)
        try {
          await control.checkpoint()
          return await runCLI(bwrap, tree, cli, worker, job, report, control, proxy)
        } finally {
          await proxy.close()
        }
      }
      const output = await offline(bwrap, tree.worktree, tree, 'git status --short --branch --ignore-submodules=all', {
        control
      })
      report(output)
      return {}
    })()
      .catch(() => ({ error: 'Isolated job failed' }))
      .then(result => (control.reason ? { error: control.reason } : result))
      .finally(() => clearTimeout(timer))
    return { done, pause: control.pause, resume: control.resume, stop: () => control.stop() }
  }

  async function inspect(job) {
    try {
      if (!ready || !job.worktree) throw new Error('Inspection unavailable')
      const { files, diff } = await inspectTree(config, job)
      const mask = redactor(workers, job.model)
      return { files: files.map(mask), diff: mask(diff) }
    } catch {
      return { files: [], diff: '', inspectionError: 'Could not inspect this worktree' }
    }
  }

  return { catalog, start, inspect }
}
