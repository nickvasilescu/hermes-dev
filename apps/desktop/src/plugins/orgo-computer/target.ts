/**
 * Orgo Computer — which Orgo computer the Computer page shows. Saved per machine through the
 * plugin's storage.
 */

import { atom } from '@hermes/plugin-sdk'

const ORGO_ORIGIN = 'https://www.orgo.ai'

export interface ComputerTarget {
  computerId: string
  name: string
}

/** The computer a person and every agent share: Orgo workspace "Hermes", `hermes-computer`. */
export const DEFAULT_COMPUTER: ComputerTarget = {
  computerId: '998d119b-ab4e-41ae-aff7-673984a66521',
  name: 'hermes-computer'
}

export const $computerTarget = atom<ComputerTarget>(DEFAULT_COMPUTER)

const UUID_SOURCE = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const BARE_ID = new RegExp(`^${UUID_SOURCE}$`, 'i')
const COMPUTER_PATH = new RegExp(`^/computers/(${UUID_SOURCE})(?:/|$)`, 'i')

/** An Orgo computer id from a bare id or a pasted link (`orgo.ai/computers/<id>`), or null. */
export function parseComputerId(raw: unknown): null | string {
  if (typeof raw !== 'string') {
    return null
  }

  const text = raw.trim()

  if (BARE_ID.test(text)) {
    return text.toLowerCase()
  }

  try {
    const url = new URL(text)
    const isOrgo = url.protocol === 'https:' && (url.hostname === 'orgo.ai' || url.hostname.endsWith('.orgo.ai'))
    const match = isOrgo ? url.pathname.match(COMPUTER_PATH) : null

    return match ? match[1].toLowerCase() : null
  } catch {
    return null
  }
}

/** A short label for the toolbar: what the person typed, else the start of the id. */
export function normalizeName(raw: unknown, computerId: string): string {
  const name = typeof raw === 'string' ? raw.trim().slice(0, 64) : ''

  return name || computerId.slice(0, 8)
}

export function readTarget(stored: unknown): ComputerTarget {
  const record = typeof stored === 'object' && stored !== null ? (stored as Record<string, unknown>) : {}
  const computerId = parseComputerId(record.computerId)

  return computerId ? { computerId, name: normalizeName(record.name, computerId) } : DEFAULT_COMPUTER
}

/** The computer's page on Orgo's web app: its live screen, sound, and Orgo's own controls. */
export function orgoUrl(target: ComputerTarget): string {
  return `${ORGO_ORIGIN}/computers/${encodeURIComponent(target.computerId)}`
}
