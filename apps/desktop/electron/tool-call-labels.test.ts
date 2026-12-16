import { describe, expect, it } from 'vitest'

import { bridgeToolCallLabels } from './tool-call-labels'
import { TOOL_LABEL_CATALOG } from './tool-label-catalog.generated'

const bridged = (name: string, args: unknown, id = 'c1') => [
  { function: { arguments: typeof args === 'string' ? args : JSON.stringify(args), name }, id }
]

describe('bridged tool-call labels', () => {
  it.each(TOOL_LABEL_CATALOG.cases.map(entry => [entry.call.name || '(unnamed)', entry] as const))(
    'labels %s exactly as Python does',
    (_name, { call, labels }) => {
      expect(bridgeToolCallLabels(bridged('tool_call', call))).toEqual({ exact: true, labels: { c1: labels } })
    }
  )

  it('labels every inner call of a batch and the search/describe bridges', () => {
    const result = bridgeToolCallLabels([
      ...bridged('tool_call', { calls: [{ name: 'cronjob_manage', arguments: { action: 'list' } }, 'junk'] }, 'a'),
      ...bridged('tool_search', { queries: ['  ', '  gmail send '] }, 'b'),
      ...bridged('tool_describe', { names: 'one' }, 'c'),
      ...bridged('web_search', { query: 'not bridged' }, 'd')
    ])

    expect(result.exact).toBe(true)
    expect(result.labels?.a.map(label => label.text)).toEqual(['Scheduling', 'Unnamed call'])
    expect(result.labels?.b[0]).toMatchObject({ action: '  gmail send ', app: 'Searching tools' })
    expect(result.labels?.c[0].action).toBe('1 tool')
    expect(result.labels).not.toHaveProperty('d')
  })

  it('hands Python what only Python can label', () => {
    const inexact = { exact: false, labels: null }

    // A plugin tool the catalog has never seen, a Python-only previewer, args only Python's str() prints.
    expect(bridgeToolCallLabels(bridged('tool_call', { name: 'some_plugin_tool', arguments: {} }))).toEqual(inexact)
    expect(bridgeToolCallLabels(bridged('tool_call', { name: 'terminal', arguments: { command: 'ls' } }))).toEqual(
      inexact
    )
    expect(
      bridgeToolCallLabels(bridged('tool_call', { name: 'process_manage', arguments: { action: ['wait'] } }))
    ).toEqual(inexact)
    expect(bridgeToolCallLabels(bridged('tool_call', '{"name": "process_manage", "arguments": NaN}'))).toEqual(inexact)
  })

  it('has nothing to label without a bridged call', () => {
    expect(bridgeToolCallLabels(null)).toEqual({ exact: true, labels: null })
    expect(bridgeToolCallLabels(bridged('read_file', { path: 'a' }))).toEqual({ exact: true, labels: null })
  })
})
