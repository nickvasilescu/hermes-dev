import { createServer } from 'node:net'
import { once } from 'node:events'
import { chmodSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { digest } from './store.mjs'
import { createHub } from './hub.mjs'
import { apiServer, ownerServer } from './transport.mjs'

async function bind(server, ...args) {
  server.listen(...args)
  await once(server, 'listening')
}
export async function serve(config, runner) {
  const path = join(config.stateDir, 'owner.sock')
  // Linux clears this lock when the process dies. Acquire it before recovering any jobs.
  const lock = createServer(socket => socket.destroy())
  await bind(lock, '\0hermes-computer-' + digest(config.stateDir))
  let hub,
    owner,
    api,
    closed = false
  const close = () => {
    if (closed) return
    closed = true
    for (const server of [api, owner]) {
      server?.close()
      server?.closeAllConnections()
    }
    hub?.close()
    lock.close()
  }
  try {
    hub = createHub(config, runner)
    owner = ownerServer(hub)
    api = apiServer(hub, { mcpOnly: Boolean(config.endpoint) || config.host !== '127.0.0.1' })
    rmSync(path, { force: true })
    await bind(owner, path)
    chmodSync(path, 0o600)
    await bind(api, config.port, config.host)
    return { close, port: api.address().port }
  } catch (error) {
    close()
    throw error
  }
}
