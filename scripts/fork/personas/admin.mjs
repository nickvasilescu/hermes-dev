// Fixed SSH command. Only structured requests on stdin; no bearer in argv or stderr.
import { request } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'

async function forward() {
  const socketPath = join(homedir(), '.local', 'state', 'hermes-computer', 'owner.sock')
  const input = []
  let size = 0
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 32768) throw new Error('Request too large')
    input.push(chunk)
  }
  const req = request({
    socketPath,
    path: '/',
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    timeout: 8000
  })
  req.once('timeout', () => req.destroy(new Error('Timeout')))
  req.end(Buffer.concat(input))
  const [response] = await once(req, 'response')
  const data = []
  for await (const chunk of response) data.push(chunk)
  return JSON.parse(Buffer.concat(data).toString())
}
const result = await forward().catch(() => ({ ok: false, error: 'Computer service unavailable' }))
process.stdout.write(JSON.stringify(result) + '\n')
