// Runs INSIDE bubblewrap. No host imports, no shell expansion of prompts,
// no credentials or model identifiers in any command line (including bwrap).
import { execFileSync, spawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import { once } from 'node:events'

const [, , kind, bin] = process.argv
const env = process.env
const model = env.WORKER_MODEL
const args = {
  codex: ['exec', '--ephemeral', '--sandbox', 'workspace-write', '-'],
  claude: ['-p', '--bare', '--strict-mcp-config', '--no-session-persistence'],
  gemini: ['--prompt', 'Complete the task supplied on standard input.'],
  hermes: ['chat', '--query-file', '-', '--quiet'],
  opencode: ['run'],
  // no-tmp: ok — this path is inside the worker's private Bubblewrap tmpfs.
  grok: ['--no-auto-update', '-p', 'Read /tmp/prompt and complete the task described there.']
}

// A disposable repository satisfies CLI root discovery, but has no host
// refs, remotes, history or hooks. The owner reviews against the real base.
// no-tmp: ok — the worker's Git metadata is ephemeral and never mounted from the host.
execFileSync('/usr/bin/git', ['init', '--quiet', '--template=', '/tmp/repo'])
delete env.WORKER_MODEL
if (kind === 'codex') {
  env.CODEX_HOME = '/home/worker/.codex'
  fs.mkdirSync(env.CODEX_HOME)
  if (model) fs.writeFileSync(`${env.CODEX_HOME}/config.toml`, `model = ${JSON.stringify(model)}\n`)
  if (env.OPENAI_API_KEY) env.CODEX_API_KEY ??= env.OPENAI_API_KEY
}
// no-tmp: ok — Grok reads the prompt from the same per-job tmpfs, outside the checkout.
if (kind === 'grok') fs.writeFileSync('/tmp/prompt', fs.readFileSync(0), { mode: 0o600 })
if (kind === 'hermes') env.HERMES_HOME = '/home/worker/hermes'
if (kind === 'opencode') {
  env.OPENCODE_DISABLE_AUTOUPDATE = '1'
  env.OPENCODE_DISABLE_PROJECT_CONFIG = '1'
  env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ model: model || undefined })
}
const modelEnv = {
  claude: 'ANTHROPIC_MODEL',
  gemini: 'GEMINI_MODEL',
  hermes: 'HERMES_MODEL',
  grok: 'GROK_DEFAULT_MODEL'
}
if (model && modelEnv[kind]) env[modelEnv[kind]] = model

// This loopback belongs only to this worker. The host end of the socket
// enforces all policy; processes here never have direct internet access.
const bridge = net.createServer(client => {
  const proxy = net.connect('/provider.sock')
  client.on('error', () => proxy.destroy())
  proxy.on('error', () => client.destroy())
  client.once('close', () => proxy.destroy())
  proxy.once('close', () => client.destroy())
  client.pipe(proxy).pipe(client)
})
bridge.maxConnections = 16
bridge.listen(0, '127.0.0.1')
await once(bridge, 'listening')
env.HTTPS_PROXY = env.https_proxy = `http://127.0.0.1:${bridge.address().port}`
env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1'
env.NODE_USE_ENV_PROXY = '1'
env.NODE_OPTIONS = '--disable-warning=UNDICI-EHPA'

const cli = spawn(bin, args[kind], { stdio: 'inherit', env })
cli.on('error', () => process.exit(126))
cli.on('exit', code => process.exit(code ?? 1))
