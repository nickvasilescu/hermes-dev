import { sanitizeComposerInput } from '@/lib/composer-input-sanitize'
import { displayModelName } from '@/lib/model-status-label'
import {
  type CompareModel,
  compareModelKey,
  noteCompareChat,
  restoreCompareModels,
  takeCompareModels
} from '@/store/compare-models'
import {
  $composerAttachments,
  $freshDraftKey,
  type ComposerAttachment,
  freezeComposerTransportPayload
} from '@/store/composer'
import { notifyError } from '@/store/notifications'
import { $currentModel, $currentProvider } from '@/store/session'

import { captureCompareTarget, type CompareChatDeps, startCompareChat } from './compare-chat'
import type { SubmitTextOptions } from './utils'

/**
 * "Same prompt, several models" at the send (after T3 Code). With extra models picked on a new
 * chat's landing, its first send also starts one background chat per extra model with the same
 * message (compare-chat.ts), while the message itself goes the ordinary way on the current model
 * and that chat opens as usual. Each chat gets its own sandbox or git worktree. A model that
 * fails says so in a toast and the others carry on; when every chat fails, the composer gets the
 * draft back (the ordinary send's rejection does that) and the landing gets its pick back.
 */

export interface CompareSendDeps extends CompareChatDeps {
  submitPrimary: (rawText: string, options?: SubmitTextOptions) => Promise<boolean>
}

/** A fresh draft's own Enter: no target, nothing queued or machine-made. */
export function isFreshDraftSend(options: SubmitTextOptions | undefined): boolean {
  return Boolean(
    options &&
    options.composerScope === null &&
    !options.sessionId &&
    !options.storedSessionId &&
    !options.fromQueue &&
    !options.displayKind
  )
}

export const compareModelLabel = (model: string): string => displayModelName(model) || model || 'Default model'

function currentModel(): CompareModel {
  return { model: $currentModel.get().trim(), provider: $currentProvider.get().trim() }
}

/** The extra models this send fans out to (none for any send but a fresh draft's own Enter). */
function extrasForSend(rawText: string, options: SubmitTextOptions | undefined): CompareModel[] {
  // A missing terminal selection stops the ordinary send with its own warning: nothing fans out,
  // and the pick stays for the retry.
  if (!isFreshDraftSend(options) || freezeComposerTransportPayload(rawText).missingLabels.length) {
    return []
  }

  const current = compareModelKey(currentModel())

  return takeCompareModels($freshDraftKey.get()).filter(model => compareModelKey(model) !== current)
}

export async function submitWithCompare(
  rawText: string,
  options: SubmitTextOptions | undefined,
  deps: CompareSendDeps
): Promise<boolean> {
  const draftKey = $freshDraftKey.get()
  const extras = extrasForSend(rawText, options)

  if (!extras.length) {
    return deps.submitPrimary(rawText, options)
  }

  // Both creates can yield before they reach the gateway. Neither may re-read the picker.
  const target = captureCompareTarget()
  const primaryLabel = compareModelLabel(currentModel().model)
  const text = sanitizeComposerInput(freezeComposerTransportPayload(rawText).transportText).trim()
  const attachments = (options?.attachments ?? $composerAttachments.get()).filter((a): a is ComposerAttachment =>
    Boolean(a)
  )

  const background = Promise.allSettled(
    extras.map(model => {
      const label = compareModelLabel(model.model)

      return startCompareChat({ ...target, attachments, label, model, text }, deps).catch((error: unknown) => {
        notifyError(error, `Couldn't start the chat on ${label}`)

        throw error
      })
    })
  )

  const primary = deps.submitPrimary(rawText, {
    ...options,
    compareWorkspace: target.compareWorkspace,
    onComposerScopeAssigned: scope => {
      noteCompareChat(scope, primaryLabel)
      options?.onComposerScopeAssigned?.(scope)
    }
  })

  void Promise.allSettled([primary, background]).then(([sent, started]) => {
    const primaryFailed = sent.status === 'rejected' || sent.value === false

    if (primaryFailed && started.status === 'fulfilled' && started.value.every(r => r.status === 'rejected')) {
      restoreCompareModels(draftKey, extras)
    }
  })

  return primary
}
