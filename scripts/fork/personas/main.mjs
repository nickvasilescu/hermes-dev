import { createRunner } from './runner.mjs'
import { loadSettings } from './settings.mjs'
import { serve } from './service.mjs'

process.umask(0o077)
if (process.platform !== 'linux' || process.getuid() === 0) throw new Error('Run on Linux as a dedicated non-root user')
const config = loadSettings()
const { close } = await serve(config, createRunner(config))
process.once('SIGTERM', close)
process.once('SIGINT', close)
