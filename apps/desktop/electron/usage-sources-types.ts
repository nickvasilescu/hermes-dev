// Fork-only (FORK.md): shape of the other-apps usage limits shared by electron/usage-sources.ts and
// the renderer's Usage page.

/** One allowance window an app reported, as the app worded it. */
export interface UsageSourceWindow {
  id: string
  /** `Weekly`, `5-hour`, or the app's own name for it. */
  label: string
  /** 0–100. */
  usedPercent: number
  /** ISO; null when the app gives none (a full window often has no reset yet). */
  resetsAt: null | string
}

/** A pool of models sharing one set of windows (Antigravity: `Gemini Models`, `Claude and GPT models`). */
export interface UsageSourceGroup {
  name: string
  windows: UsageSourceWindow[]
}

export interface UsageSourceResult {
  id: string
  /** The app's product name. */
  name: string
  /** `ok`: groups hold what it reported. `unavailable`: installed but it can't report here (message
   *  says why, in its words where it gave any). `error`: the read failed. */
  status: 'error' | 'ok' | 'unavailable'
  groups: UsageSourceGroup[]
  message: null | string
  /** Epoch ms of the read that produced this. */
  fetchedAt: number
}
