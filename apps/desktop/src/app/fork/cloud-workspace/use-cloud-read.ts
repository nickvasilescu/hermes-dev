import { useLayoutEffect, useRef, useState } from 'react'

import { cloudRequest } from '@/store/cloud-workspace'

export type CloudResult = Awaited<ReturnType<typeof cloudRequest>>
export interface CloudProps {
  sessionId: string
}

type Read = { action: 'list' | 'read'; path: string } | { action: 'review' }

/** Paid reads are gestures, not queries: no cache, focus refetch, retries or implicit reactivation. */
export function useCloudRead(sessionId: string) {
  const serial = useRef(0)
  const [state, setState] = useState<'failed' | 'loading' | CloudResult | null>(null)

  useLayoutEffect(
    () => () => {
      serial.current++
    },
    [sessionId]
  )

  function reset() {
    serial.current++
    setState(null)
  }

  async function load(params: Read) {
    const id = ++serial.current
    setState('loading')
    try {
      const result = await cloudRequest(sessionId, params)
      const valid = params.action === 'list' ? Array.isArray(result.entries) : typeof result.text === 'string'
      if (serial.current === id) {
        setState(valid ? result : 'failed')
      }
    } catch {
      if (serial.current === id) {
        setState('failed')
      }
    }
  }

  return {
    load,
    reset,
    busy: state === 'loading',
    failed: state === 'failed',
    data: typeof state === 'object' ? state : null
  }
}
