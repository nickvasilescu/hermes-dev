import { atom } from 'nanostores'

// Runtime IDs belong to the canonical authority (a profile-scoped creation digest). Only
// accept an affirmative receipt; never infer ownership from a folder or a global terminal setting.
interface Binding {
  backend: string | null
  confirmed: boolean
}

export const $cloudBindings = atom<ReadonlyMap<string, Binding>>(new Map())

interface Snapshot {
  session_id?: string
  info?: { launch_request?: Record<string, unknown> | null; terminal_backend?: unknown }
}

const selectionFields = ['execution_target', 'execution_repository', 'execution_base'] as const

function completeSelection(request: Record<string, unknown>) {
  return selectionFields.every(field => typeof request[field] === 'string' && request[field].trim() !== '')
}

export function verifyCloudCreate(params: Record<string, unknown>, info: Snapshot['info']): void {
  if (!selectionFields.some(field => field in params)) {
    return
  }

  if (
    params.execution_target === 'local' ||
    params.execution_target !== info?.terminal_backend ||
    !completeSelection(params) ||
    selectionFields.some(field => params[field] !== info?.launch_request?.[field])
  ) {
    throw new Error('The gateway did not confirm the cloud sandbox. No message was sent.')
  }
}

function receipt(snapshot: Snapshot, requested?: Record<string, unknown>): string | null | undefined {
  if (requested) {
    verifyCloudCreate(requested, snapshot.info)
  }

  const launch = snapshot.info?.launch_request
  const backend = launch?.execution_target
  const terminal = snapshot.info?.terminal_backend

  // Old receipts have neither mapping field. A partial mapping is never a legacy receipt.
  if (launch && ('execution_repository' in launch || 'execution_base' in launch) && !completeSelection(launch)) {
    throw new Error('The gateway returned an incomplete cloud workspace.')
  }

  if (backend === undefined) {
    // The stock Desktop gateway predates terminal_backend but echoes the frozen GUI
    // launch. An empty snapshot or an unrelated remote terminal is not a host receipt.
    const legacy = terminal === undefined && launch?.source === 'gui'
    return terminal === 'local' || legacy ? null : undefined
  }

  if (
    !snapshot.session_id ||
    !backend ||
    typeof backend !== 'string' ||
    backend === 'local' ||
    backend !== terminal ||
    (requested && requested.execution_target !== backend)
  ) {
    throw new Error('The gateway could not confirm the cloud workspace. No message was sent.')
  }

  return backend
}

export function recordCloudBinding(snapshot: Snapshot, requested?: Record<string, unknown>): void {
  const id = snapshot.session_id
  const bindings = $cloudBindings.get()
  const previous = id ? bindings.get(id) : undefined
  let confirmed = false
  try {
    const backend = receipt(snapshot, requested)
    if (previous && previous.backend !== backend && (previous.backend !== null || backend !== undefined)) {
      throw new Error('The gateway changed the session workspace. No message was sent.')
    }
    if (id && backend !== undefined) {
      confirmed = true
      if (!previous?.confirmed) {
        $cloudBindings.set(new Map(bindings).set(id, { backend, confirmed }))
      }
    }
  } finally {
    // Keep the expected target for a retry, but revoke both sets of controls on a bad receipt.
    if (!confirmed && id && previous?.confirmed) {
      $cloudBindings.set(new Map(bindings).set(id, { ...previous, confirmed: false }))
    }
  }
}
