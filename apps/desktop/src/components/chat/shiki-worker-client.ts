import type { HighlightInput, HighlightResult } from './shiki-render'

// Share one engine across the window. A stuck grammar or a failed chunk must
// not retain waiting code blocks forever; a later mount can start afresh.
const WORKER_TIMEOUT_MS = 30_000
let worker: Worker | undefined
let nextId = 0
const pending = new Map<number, (result: HighlightResult) => void>()

function resetWorker(instance: Worker) {
  if (instance !== worker) {
    return
  }

  worker = undefined
  instance.terminate()
  pending.forEach(finish => finish(null))
  pending.clear()
}

function createWorker() {
  const instance = new Worker(new URL('./shiki.worker.ts', import.meta.url), { type: 'module' })
  instance.onerror = instance.onmessageerror = () => resetWorker(instance)
  instance.onmessage = ({ data }: MessageEvent<{ id: number; result: HighlightResult }>) => {
    pending.get(data.id)?.(data.result)
    pending.delete(data.id)
  }

  return instance
}

export function requestHighlight(input: HighlightInput): Promise<HighlightResult> {
  try {
    worker ??= createWorker()
  } catch {
    return Promise.resolve(null)
  }

  const instance = worker
  const id = ++nextId
  const { promise, resolve } = Promise.withResolvers<HighlightResult>()
  const timeout = setTimeout(() => resetWorker(instance), WORKER_TIMEOUT_MS)
  pending.set(id, result => {
    clearTimeout(timeout)
    resolve(result)
  })

  try {
    instance.postMessage({ id, ...input })
  } catch {
    resetWorker(instance)
  }

  return promise
}
