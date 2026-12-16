// Fork-only (FORK.md): shape of the upstream-sync status shared by electron/fork-sync.ts and the renderer.

export interface ForkSyncStatus {
  supported: boolean
  behind?: number
  fetchedAt?: null | number
  phase?: null | string
  reason?: null | string
  restartNeeded?: boolean
  /** `idle` | `running` | `blocked` | `ready` | `applied` (scripts/fork/upstream-sync.mjs). */
  state?: string
  updatedAt?: null | string
}
