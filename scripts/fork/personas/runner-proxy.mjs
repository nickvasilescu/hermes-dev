// Workers never join the host network namespace. This job-private socket is
// their only route out. Tunnel TLS to selected provider addresses, not to
// arbitrary URLs, LAN services, metadata, other workers, or a local gateway.
// Assumes a trusted host resolver and provider infrastructure; this limits
// destinations, not API spend, data sent to a provider, or virtual hosts on a
// shared edge. Use scoped, disposable keys and only authorize suitable repos.
import { lookup } from 'node:dns/promises'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'

const providers = {
  ANTHROPIC_API_KEY: 'api.anthropic.com',
  OPENAI_API_KEY: 'api.openai.com',
  CODEX_API_KEY: 'api.openai.com',
  GEMINI_API_KEY: 'generativelanguage.googleapis.com',
  GOOGLE_API_KEY: 'generativelanguage.googleapis.com',
  OPENROUTER_API_KEY: 'openrouter.ai',
  XAI_API_KEY: 'api.x.ai'
}

function blockedIPs() {
  const blocked = new net.BlockList()
  for (const range of [
    '0.0.0.0/8',
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '169.254.0.0/16',
    '172.16.0.0/12',
    '192.0.0.0/24',
    '192.0.2.0/24',
    '192.88.99.0/24',
    '192.168.0.0/16',
    '198.18.0.0/15',
    '198.51.100.0/24',
    '203.0.113.0/24',
    '224.0.0.0/3'
  ]) {
    const [address, bits] = range.split('/')
    blocked.addSubnet(address, Number(bits))
  }
  for (const endpoint of Object.values(os.networkInterfaces()).flat()) {
    if (endpoint.family === 'IPv4') blocked.addAddress(endpoint.address)
  }
  return blocked
}

export async function providerProxy(root, env = {}) {
  const allowed = Object.keys(env)
    .map(key => providers[key])
    .filter(Boolean)
  const blocked = blockedIPs()
  const clients = new Set()
  const server = http.createServer({ maxHeaderSize: 8192 }, (_, response) => response.writeHead(403).end())
  server.maxConnections = 16
  server.on('connection', socket => {
    clients.add(socket)
    socket.once('close', () => clients.delete(socket))
    socket.on('error', () => socket.destroy())
    socket.setTimeout(120_000, () => socket.destroy())
  })
  server.on('connect', async (request, socket, head) => {
    const host = allowed.find(name => `${name}:443` === request.url)
    if (!host) return socket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
    try {
      const { address } = await lookup(host, { family: 4 })
      if (socket.destroyed || !net.isIPv4(address) || blocked.check(address)) return socket.destroy()
      const upstream = net.connect(443, address)
      socket.once('close', () => upstream.destroy())
      upstream.once('error', () => socket.destroy())
      upstream.once('close', () => socket.destroy())
      upstream.once('connect', () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        upstream.write(head)
        socket.pipe(upstream).pipe(socket)
      })
    } catch {
      socket.destroy()
    }
  })
  // sockaddr_un is short; use a dirfd so long state paths cannot truncate.
  const dir = fs.openSync(root, fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW)
  try {
    server.listen(`/proc/self/fd/${dir}/provider.sock`)
    await once(server, 'listening')
  } catch (error) {
    fs.closeSync(dir)
    throw error
  }
  return {
    socket: path.join(root, 'provider.sock'),
    async close() {
      for (const client of clients) client.destroy()
      await new Promise(resolve => server.close(resolve))
      fs.closeSync(dir)
    }
  }
}
