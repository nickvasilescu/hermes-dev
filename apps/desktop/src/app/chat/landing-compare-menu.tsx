import type { ModelOptionsResult } from '@hermes/shared'
import { useStore } from '@nanostores/react'
import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'

import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSearch,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu'
import { Tip } from '@/components/ui/tooltip'
import { Cpu } from '@/lib/icons'
import { modelOptionsQueryKey, requestModelOptions } from '@/lib/model-options'
import { displayModelName } from '@/lib/model-status-label'
import {
  $comparePick,
  clearCompareModels,
  compareExtrasFor,
  type CompareModel,
  compareModelKey,
  MAX_COMPARE_MODELS,
  toggleCompareModel
} from '@/store/compare-models'
import { $freshDraftKey } from '@/store/composer'
import { $currentModel, $currentProvider } from '@/store/session'

/** One provider's pickable models in the compare menu. */
export interface CompareModelGroup {
  name: string
  models: CompareModel[]
}

/** The catalog's models a comparison can add: signed-in providers only, the current model left
 *  out (it is always in), narrowed by the menu's search. */
export function compareModelGroups(
  options: ModelOptionsResult | null | undefined,
  current: CompareModel,
  query: string
): CompareModelGroup[] {
  const needle = query.trim().toLowerCase()
  const currentKey = compareModelKey(current)

  return (options?.providers ?? []).flatMap(provider => {
    if (provider.authenticated === false) {
      return []
    }

    const models = (provider.models ?? [])
      .map(model => ({ model, provider: provider.slug }))
      .filter(entry => compareModelKey(entry) !== currentKey)
      .filter(entry => !needle || `${provider.name} ${entry.model}`.toLowerCase().includes(needle))

    return models.length ? [{ models, name: provider.name || provider.slug }] : []
  })
}

const SEARCH_FROM = 8

/**
 * "Same prompt, several models" on a new chat's landing (after T3 Code's multi-model start): the
 * current model is always in, and up to three more can be added. Sending then starts one chat per
 * model with the same first message, each in its own worktree in a git folder (compare-send.ts).
 * Quiet until used: an icon alone, then "N models".
 */
export function LandingCompareMenu({ profile }: { profile: string }) {
  const draftKey = useStore($freshDraftKey)
  const currentModel = useStore($currentModel).trim()
  const currentKey = compareModelKey({ model: currentModel, provider: useStore($currentProvider).trim() })
  // A pick that has since become the composer's own model is not an extra (the send drops it too).
  const extras = compareExtrasFor(useStore($comparePick), draftKey).filter(
    entry => compareModelKey(entry) !== currentKey
  )
  const names = [currentModel, ...extras.map(entry => entry.model)].map(modelName)

  return (
    <DropdownMenu>
      <Tip label={extras.length ? `Sends to ${names.join(', ')}` : 'Send to several models at once'}>
        <DropdownMenuTrigger asChild>
          <button
            aria-label={extras.length ? `${extras.length + 1} models` : 'Compare models'}
            className="landing-context-pill"
            data-active={extras.length ? 'true' : undefined}
            data-slot="landing-compare"
            type="button"
          >
            <Cpu aria-hidden className="size-3.5 shrink-0" />
            {extras.length > 0 && <span className="truncate">{extras.length + 1} models</span>}
          </button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="max-h-96 w-72 overflow-y-auto p-1" sideOffset={6}>
        <CompareMenuItems draftKey={draftKey} extras={extras} profile={profile} />
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const modelName = (model: string) => displayModelName(model) || model

/** The open menu: mounted only while it is open, so the catalog is asked for on first open. */
function CompareMenuItems({
  draftKey,
  extras,
  profile
}: {
  draftKey: string
  extras: CompareModel[]
  profile: string
}) {
  const currentModel = useStore($currentModel).trim()
  const currentProvider = useStore($currentProvider).trim()
  const [query, setQuery] = useState('')

  // The catalog the composer's model menu lists (model.options, explicit models only).
  const options = useQuery({
    queryFn: () => requestModelOptions({ profile }),
    queryKey: [...modelOptionsQueryKey(profile), 'compare']
  })

  const groups = compareModelGroups(options.data, { model: currentModel, provider: currentProvider }, query)
  const total = options.data?.providers?.reduce((sum, provider) => sum + (provider.models?.length ?? 0), 0) ?? 0
  const picked = new Set(extras.map(compareModelKey))
  const full = extras.length >= MAX_COMPARE_MODELS - 1

  return (
    <>
      <DropdownMenuLabel className="grid gap-0.5 font-normal">
        <span>Send to several models</span>
        <span className="text-[0.6875rem] text-(--ui-text-tertiary)">
          One chat per model, each in its own worktree in a git folder. Up to {MAX_COMPARE_MODELS}.
        </span>
      </DropdownMenuLabel>
      <DropdownMenuCheckboxItem checked disabled>
        <span className="min-w-0 flex-1 truncate">{currentModel ? modelName(currentModel) : 'Current model'}</span>
        <span className="text-[0.6875rem] text-(--ui-text-tertiary)">current</span>
      </DropdownMenuCheckboxItem>
      <DropdownMenuSeparator />
      {total > SEARCH_FROM && <DropdownMenuSearch onValueChange={setQuery} placeholder="Search models" value={query} />}
      {options.isPending && <DropdownMenuItem disabled>Loading…</DropdownMenuItem>}
      {!options.isPending && groups.length === 0 && <DropdownMenuItem disabled>No other models</DropdownMenuItem>}
      {groups.map(group => (
        <div key={group.name} role="group">
          <DropdownMenuLabel className="text-[0.6875rem] font-normal text-(--ui-text-tertiary)">
            {group.name}
          </DropdownMenuLabel>
          {group.models.map(entry => {
            const on = picked.has(compareModelKey(entry))

            return (
              <DropdownMenuCheckboxItem
                checked={on}
                disabled={!on && full}
                key={compareModelKey(entry)}
                onCheckedChange={() => toggleCompareModel(draftKey, entry)}
                // Several picks in one visit: the menu stays open.
                onSelect={event => event.preventDefault()}
              >
                <span className="min-w-0 flex-1 truncate">{modelName(entry.model)}</span>
              </DropdownMenuCheckboxItem>
            )
          })}
        </div>
      ))}
      {extras.length > 0 && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => clearCompareModels()}>Just the current model</DropdownMenuItem>
        </>
      )}
    </>
  )
}
