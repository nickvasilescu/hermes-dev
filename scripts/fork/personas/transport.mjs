import { createServer } from 'node:http'
import { ensure, Refused } from './store.mjs'
import { rpc, tools, validateTool, versions } from './tools.mjs'

function respond(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff'
  })
  res.end(body == null ? undefined : JSON.stringify(body))
}
function listener(dispatch) {
  const server = createServer(
    { requestTimeout: 10000, headersTimeout: 6000, keepAliveTimeout: 3000, connectionsCheckingInterval: 3000 },
    async (req, res) => {
      const fail = (code, error) => respond(res, code, { ok: false, error })
      try {
        if (req.headers.origin !== undefined) return fail(403, 'Browser origins are not permitted')
        if (req.method !== 'POST') return fail(405, 'POST only')
        if (req.headers['content-type']?.split(';')[0].trim() !== 'application/json') return fail(415, 'JSON required')
        const chunks = []
        let size = 0
        for await (const chunk of req) {
          size += chunk.length
          if (size > 32768) return fail(413, 'Request too large')
          chunks.push(chunk)
        }
        let data
        try {
          data = JSON.parse(Buffer.concat(chunks).toString())
        } catch {
          return fail(400, 'Invalid JSON')
        }
        ensure(data && !Array.isArray(data) && typeof data === 'object', 'Expected an object')
        await dispatch(req, data, (status, value) => respond(res, status, value), fail)
      } catch (e) {
        if (!res.headersSent)
          fail(e instanceof Refused ? 400 : 500, e instanceof Refused ? e.message : 'Request failed')
      }
    }
  )
  server.maxConnections = 64
  return server
}
// This server is bound to the private Unix socket only, never a TCP listener.
export function ownerServer(hub) {
  return listener(async (req, data, send, fail) => {
    if (req.url !== '/') return fail(404, 'Not found')
    send(200, { ok: true, data: await hub.admin(data) })
  })
}
function throttle() {
  const counts = new Map()
  return id => {
    const now = Date.now()
    const bucket = counts.get(id)
    if (!bucket || bucket.until <= now) {
      counts.set(id, { count: 1, until: now + 60000 })
      return false
    }
    return ++bucket.count > 120
  }
}
export function apiServer(hub, { mcpOnly = false } = {}) {
  const limited = throttle()
  return listener(async (req, data, send, fail) => {
    const auth = req.headers.authorization
    const credential = auth?.startsWith('Bearer ') ? auth.slice(7) : ''
    const actor = hub.authenticate(credential)
    if (!actor) return fail(401, 'Agent credential required')
    if (limited(actor)) return fail(429, 'Wait before retrying')
    if (req.url === '/mcp') {
      const version = req.headers['mcp-protocol-version']
      if (version !== undefined && !versions.includes(version)) return fail(400, 'Unsupported MCP protocol version')
      const response = await rpc(hub, actor, data)
      return send(response === null ? 202 : 200, response)
    }
    if (mcpOnly) return fail(404, 'Not found')
    const tool = tools.find(t => req.url === `/v1/${t.name}`)
    if (!tool) return fail(404, 'Not found')
    validateTool(tool.name, data)
    return send(200, await hub.call(actor, tool.name, data))
  })
}
