import { atom } from 'nanostores'

import { Codecs, persistentAtom } from '@/lib/persisted'

/**
 * "Same prompt, several models" (after T3 Code): the extra models a new chat's first message also
 * goes to, each as a chat of its own (in its own worktree in a git folder) so the answers can be
 * compared side by side in the Inbox. The pick belongs to ONE fresh draft (its draft key), so it
 * never follows the user into another chat or into the next new chat.
 */
export interface CompareModel {
  model: string
  provider: string
}

/** The current model plus up to three more: past four the Inbox stops reading as one comparison. */
export const MAX_COMPARE_MODELS = 4

export const compareModelKey = ({ model, provider }: CompareModel): string => `${provider}::${model}`

interface ComparePick {
  draftKey: string
  extras: CompareModel[]
}

export const $comparePick = atom<ComparePick | null>(null)

/** The extra models picked on `draftKey`'s landing (none for any other draft). */
export function compareExtrasFor(pick: ComparePick | null, draftKey: string): CompareModel[] {
  return pick?.draftKey === draftKey ? pick.extras : []
}

function setExtras(draftKey: string, extras: CompareModel[]): void {
  $comparePick.set(extras.length ? { draftKey, extras } : null)
}

/** Adds or removes one extra model; past the cap an add does nothing (the menu disables it). */
export function toggleCompareModel(draftKey: string, model: CompareModel): void {
  const extras = compareExtrasFor($comparePick.get(), draftKey)
  const key = compareModelKey(model)

  if (extras.some(entry => compareModelKey(entry) === key)) {
    setExtras(
      draftKey,
      extras.filter(entry => compareModelKey(entry) !== key)
    )
  } else if (extras.length < MAX_COMPARE_MODELS - 1) {
    setExtras(draftKey, [...extras, model])
  }
}

export function clearCompareModels(): void {
  $comparePick.set(null)
}

/** A send consumes its draft's pick: the landing is gone once the first chat exists. */
export function takeCompareModels(draftKey: string): CompareModel[] {
  const extras = compareExtrasFor($comparePick.get(), draftKey)

  if (extras.length) {
    $comparePick.set(null)
  }

  return extras
}

/** Gives a failed send its pick back, unless the user already picked again. */
export function restoreCompareModels(draftKey: string, extras: CompareModel[]): void {
  if (extras.length && !$comparePick.get()) {
    setExtras(draftKey, extras)
  }
}

// Persisted so a comparison still reads as one after a reload; bounded, oldest out first.
const COMPARE_CHAT_LIMIT = 200

/** The model each compared chat was started on, by stored session id (its Inbox card names it). */
export const $compareChatModels = persistentAtom<Record<string, string>>(
  'hermes.desktop.compareChatModels',
  {},
  Codecs.stringRecord
)

export function noteCompareChat(storedSessionId: string, model: string): void {
  if (!storedSessionId || !model) {
    return
  }

  const entries = Object.entries({ ...$compareChatModels.get(), [storedSessionId]: model })

  $compareChatModels.set(Object.fromEntries(entries.slice(-COMPARE_CHAT_LIMIT)))
}

/** The model a card's chat was compared on: by its id, or by its lineage root once compression
 *  has continued it under a new id. */
export function compareModelFor(
  models: Record<string, string>,
  row: { _lineage_root_id?: null | string; id: string }
): string | undefined {
  return models[row.id] ?? (row._lineage_root_id ? models[row._lineage_root_id] : undefined)
}

/** A card's detail line with the model in front (the rest truncates first). */
export function withCompareModel(model: string | undefined, detail: string): string {
  return model && detail ? `${model} · ${detail}` : model || detail
}
