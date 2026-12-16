import type { CanonicalRpcMethods } from '@hermes/shared'
import { atom } from 'nanostores'

export type WorkThreadRequest = CanonicalRpcMethods['session.work_threads']
export type WorkThread = WorkThreadRequest['result']['threads'][number]

export interface WorkThreadSnapshot {
  connectionId: string
  parentIds: string[]
  threads: WorkThread[]
  working: string[]
  blocked: string[]
  interrupted: string[]
}

/** Read-only hints, never a substitute for a session list row or runtime binding. */
export const $workThreads = atom<WorkThreadSnapshot | null>(null)
