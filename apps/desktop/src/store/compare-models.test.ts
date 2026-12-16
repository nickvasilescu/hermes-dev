import { beforeEach, describe, expect, it } from 'vitest'

import {
  $compareChatModels,
  $comparePick,
  compareExtrasFor,
  compareModelFor,
  MAX_COMPARE_MODELS,
  noteCompareChat,
  takeCompareModels,
  toggleCompareModel,
  withCompareModel
} from './compare-models'

const model = (name: string) => ({ model: name, provider: 'openrouter' })

describe('compare pick on a new chat landing', () => {
  beforeEach(() => {
    $comparePick.set(null)
    $compareChatModels.set({})
  })

  it('belongs to the draft it was made on', () => {
    toggleCompareModel('draft-a', model('gpt-5.2'))

    expect(compareExtrasFor($comparePick.get(), 'draft-a')).toEqual([model('gpt-5.2')])
    expect(compareExtrasFor($comparePick.get(), 'draft-b')).toEqual([])
    expect(takeCompareModels('draft-b')).toEqual([])
    expect(takeCompareModels('draft-a')).toEqual([model('gpt-5.2')])
    expect($comparePick.get()).toBeNull()
  })

  it('toggles, and stops at four models counting the current one', () => {
    for (const name of ['a', 'b', 'c', 'd']) {
      toggleCompareModel('draft', model(name))
    }

    expect(compareExtrasFor($comparePick.get(), 'draft').map(entry => entry.model)).toEqual(['a', 'b', 'c'])
    expect(MAX_COMPARE_MODELS).toBe(4)

    toggleCompareModel('draft', model('b'))
    expect(compareExtrasFor($comparePick.get(), 'draft').map(entry => entry.model)).toEqual(['a', 'c'])
  })
})

describe('a compared chat on its Inbox card', () => {
  beforeEach(() => $compareChatModels.set({}))

  it('names its model ahead of the branch, also after compression continued it', () => {
    noteCompareChat('st-1', 'GPT-5.2')
    const models = $compareChatModels.get()

    expect(withCompareModel(compareModelFor(models, { id: 'st-1' }), 'hermes/fix-login')).toBe(
      'GPT-5.2 · hermes/fix-login'
    )
    expect(compareModelFor(models, { _lineage_root_id: 'st-1', id: 'st-1-tip' })).toBe('GPT-5.2')
    expect(withCompareModel(compareModelFor(models, { id: 'other' }), 'hermes/x')).toBe('hermes/x')
    expect(withCompareModel('GPT-5.2', '')).toBe('GPT-5.2')
  })
})
