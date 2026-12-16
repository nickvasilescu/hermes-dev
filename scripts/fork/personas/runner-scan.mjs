// Trusted, offline bubblewrap entry point. The only input besides the read-only
// tree is a pipe of literal credentials. Return a verdict, never names or data.
import fs from 'node:fs'

const secrets = JSON.parse(fs.readFileSync(0, 'utf8')).map(value => Buffer.from(value))
const overlap = Math.max(1, ...secrets.map(value => value.length)) - 1
const block = Buffer.alloc(65536 + overlap)
const slash = Buffer.from('/')
const gitMarker = Buffer.from('.git')

function check(bytes) {
  if (secrets.some(secret => bytes.includes(secret))) process.exit(1)
}

function scanFile(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    let retained = 0
    for (;;) {
      const count = fs.readSync(fd, block, retained, 65536)
      if (!count) return
      const end = retained + count
      check(block.subarray(0, end))
      // A match can cross a short read or a full block, including in binary data.
      retained = Math.min(overlap, end)
      block.copy(block, 0, end - retained, end)
    }
  } finally {
    fs.closeSync(fd)
  }
}

function scan(directory) {
  for (const name of fs.readdirSync(directory ?? '.', { encoding: 'buffer' })) {
    if (!directory && name.equals(gitMarker)) continue // shadowed by the runner
    const entry = directory ? Buffer.concat([directory, slash, name]) : name
    check(entry)
    const stat = fs.lstatSync(entry)
    if (stat.isDirectory()) scan(entry)
    else if (!stat.isFile() || stat.nlink !== 1) process.exit(1)
    else if (secrets.length) scanFile(entry)
  }
}

process.chdir('/work')
scan()
fs.writeSync(3, 'ok')
