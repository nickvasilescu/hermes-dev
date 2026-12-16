/**
 * Labels for the inner calls of bridged `tool_call` / `tool_search` / `tool_describe` calls, exactly
 * as Python's `tools/tool_labels.py` + `agent/display.py` build them for the HTTP transcript page
 * (`hermes_cli/web_routers/sessions.py::_stored_tool_call_labels`).
 *
 * Python data (registry emojis, curated English verbs, preview strings, the primary-argument table)
 * comes from `tool-label-catalog.generated.ts`. Whatever this port cannot reproduce exactly (a plugin
 * tool missing from the catalog, a tool with a Python-only previewer or redacted args, an argument
 * only Python's `str()` can print) makes the result inexact, and the caller sends the page to Python.
 */
import { codePointLength, sliceCodePoints } from './python-text'
import { TOOL_LABEL_CATALOG } from './tool-label-catalog.generated'

export interface ToolLabelPayload {
  action: string
  app: string
  emoji: string
  kind: string
  name: string
  preview: string
  text: string
}

export type ToolCallLabels = Record<string, ToolLabelPayload[]>

/** `exact: false` = only Python can label this message; `labels` is null when nothing is bridged. */
export interface BridgeLabelResult {
  exact: boolean
  labels: null | ToolCallLabels
}

interface ToolLabelCatalog {
  appTitles: Record<string, string>
  fallbackPreviewKeys: readonly string[]
  previewStrings: Record<string, string>
  primaryArgs: Record<string, string>
  pythonOnlyPreviews: readonly string[]
  tools: Record<string, { app: string; emoji: string }>
}

const CATALOG: ToolLabelCatalog = TOOL_LABEL_CATALOG
const PYTHON_ONLY_PREVIEWS = new Set(CATALOG.pythonOnlyPreviews)
const CONNECTOR_EMOJI = '🔗'
const MCP_EMOJI = '🔌'
const DEFAULT_TOOL_EMOJI = '⚡'

type Args = Record<string, unknown>
/** A preview, or null when only Python can build it. */
type Preview = null | string

class InexactLabel extends Error {}

function isRecord(value: unknown): value is Args {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/** Python `str()` for the scalars a preview prints; anything else is Python's to render. */
function pyStr(value: unknown): string {
  if (typeof value === 'string') {
    return value
  }

  if (typeof value === 'boolean') {
    return value ? 'True' : 'False'
  }

  if (value === null) {
    return 'None'
  }

  if (typeof value === 'number' && Number.isFinite(value) && !String(value).includes('e')) {
    return String(value)
  }

  throw new InexactLabel()
}

function truthy(value: unknown): boolean {
  if (Array.isArray(value)) {
    return value.length > 0
  }

  return isRecord(value) ? Object.keys(value).length > 0 : Boolean(value)
}

function oneline(text: string): string {
  return text.split(/\s+/).filter(Boolean).join(' ')
}

function clip(text: string, count: number): string {
  return `${sliceCodePoints(text, count)}${codePointLength(text) > count ? '...' : ''}`
}

function format(key: string, values: Record<string, number | string>): string {
  return CATALOG.previewStrings[key].replace(/\{(\w+)\}/g, (match, name: string) =>
    name in values ? String(values[name]) : match
  )
}

function processManagePreview(args: Args): Preview {
  const { action, data, session_id: sid, timeout } = args

  const parts = [
    truthy(action) ? pyStr(action) : '',
    truthy(sid) ? sliceCodePoints(pyStr(sid), 16) : '',
    truthy(data) ? `"${oneline(sliceCodePoints(pyStr(data), 20))}"` : '',
    truthy(timeout) && action === 'wait' ? `${pyStr(timeout)}s` : ''
  ]

  return parts.filter(Boolean).join(' ')
}

// A builder Python raises inside (e.g. `_oneline` of a number) previews as "".
function sessionSearchPreview(args: Args): Preview {
  const query = 'query' in args ? args.query : ''

  return typeof query === 'string' ? format('session_search_recall', { query: clip(oneline(query), 25) }) : ''
}

function todoCount(todos: unknown): null | number {
  if (Array.isArray(todos)) {
    return todos.length
  }

  if (typeof todos === 'string') {
    return codePointLength(todos)
  }

  return isRecord(todos) ? Object.keys(todos).length : null
}

function todoListPreview(args: Args): Preview {
  if (args.todos === undefined || args.todos === null) {
    return format('todo_reading', {})
  }

  const count = todoCount(args.todos)
  const verb = CATALOG.previewStrings[truthy(args.merge) ? 'todo_verb_updating' : 'todo_verb_planning']

  return count === null ? '' : format('todo_tasks', { count, verb })
}

function primaryArgPreview(name: string, args: Args): Preview {
  const key = CATALOG.primaryArgs[name] || CATALOG.fallbackPreviewKeys.find(candidate => candidate in args)

  if (!key || !(key in args)) {
    return ''
  }

  const value = args[key]

  return oneline(pyStr(Array.isArray(value) ? (value.length ? value[0] : '') : value))
}

const PREVIEW_BUILDERS: Record<string, (args: Args) => Preview> = {
  process_manage: processManagePreview,
  session_search: sessionSearchPreview,
  todo_list: todoListPreview
}

/** `_arg_preview` → `build_tool_preview` at the default (unlimited) preview length. */
function argPreview(name: string, args: unknown): Preview {
  if (!isRecord(args) || Object.keys(args).length === 0) {
    return ''
  }

  if (PYTHON_ONLY_PREVIEWS.has(name)) {
    return null
  }

  const builder = PREVIEW_BUILDERS[name]

  return builder ? builder(args) : primaryArgPreview(name, args)
}

function appTitle(slug: string): string {
  const key = slug.trim()

  return (
    CATALOG.appTitles[key.toLowerCase()] ||
    key
      .replace(/[-_]/g, ' ')
      .split(/\s+/)
      .filter(Boolean)
      .map(word => word[0].toUpperCase() + word.slice(1))
      .join(' ') ||
    key
  )
}

function actionPhrase(tool: string, appSlug = ''): string {
  let text = tool.trim()
  const prefix = `${appSlug.replace(/-/g, '_').toUpperCase()}_`

  if (appSlug && text.toUpperCase().startsWith(prefix)) {
    text = text.slice(prefix.length)
  }

  return text.replace(/[-_]/g, ' ').split(/\s+/).filter(Boolean).join(' ').toLowerCase()
}

function label(kind: string, app: string, action: string, emoji: string, name: string, preview: Preview) {
  if (preview === null) {
    throw new InexactLabel()
  }

  return { action, app, emoji, kind, name, preview, text: action ? `${app} · ${action}` : app }
}

/** `parse_connector_name`: `connectors__<connector>__<tool>`, split at most twice. */
function connectorParts(name: string): null | { connector: string; tool: string } {
  const first = name.indexOf('__')
  const second = first < 0 ? -1 : name.indexOf('__', first + 2)

  if (second < 0 || name.slice(0, first) !== 'connectors') {
    return null
  }

  const connector = name.slice(first + 2, second)
  const tool = name.slice(second + 2)

  return connector && tool ? { connector, tool } : null
}

function connectorLabel(name: string, parts: { connector: string; tool: string }, args: unknown) {
  const alias = isRecord(args) ? args.connector_alias : undefined
  const action = actionPhrase(parts.tool, parts.connector)
  const shown = typeof alias === 'string' && alias.trim() ? `${action} (${alias.trim()})` : action

  return label('connector', appTitle(parts.connector), shown, CONNECTOR_EMOJI, name, argPreview(name, args))
}

function namedToolLabel(name: string, args: unknown): null | ToolLabelPayload {
  const connector = connectorParts(name)

  if (connector) {
    return connectorLabel(name, connector, args)
  }

  if (name.startsWith('mcp__')) {
    const rest = name.slice('mcp__'.length)
    const sep = rest.indexOf('__')
    const tool = sep < 0 ? '' : rest.slice(sep + 2)

    if (tool) {
      return label('mcp', appTitle(rest.slice(0, sep)), actionPhrase(tool), MCP_EMOJI, name, argPreview(name, args))
    }
  }

  const local = CATALOG.tools[name]

  if (!local) {
    throw new InexactLabel()
  }

  return label('tool', local.app, '', local.emoji, name, argPreview(name, args))
}

function toolCallEntryLabel(entry: unknown): ToolLabelPayload {
  const call = isRecord(entry) ? entry : {}
  const name = call.name

  return (
    (typeof name === 'string' && name.trim() ? namedToolLabel(name, call.arguments) : null) ??
    label('tool', 'Unnamed call', '', DEFAULT_TOOL_EMOJI, '', argPreview('', call.arguments))
  )
}

function listOf(value: unknown): unknown[] {
  if (typeof value === 'string') {
    return [value]
  }

  return Array.isArray(value) ? value : []
}

/** `str(q or "")` then strip, but the label keeps `str(q)` itself. */
function firstQuery(queries: unknown): string {
  for (const query of Array.isArray(queries) || typeof queries === 'string' ? listOf(queries) : []) {
    const text = truthy(query) ? pyStr(query) : ''

    if (text.trim()) {
      return text
    }
  }

  return ''
}

const BRIDGE_LABELERS: Record<string, (args: Args, fnName: string) => ToolLabelPayload[]> = {
  tool_call: args => (Array.isArray(args.calls) ? args.calls : [args]).map(toolCallEntryLabel),
  tool_describe: (args, fnName) => {
    const count = listOf(args.names).length

    return [label('tool', 'Reading tool details', count === 1 ? '1 tool' : `${count} tools`, '📖', fnName, '')]
  },
  tool_search: (args, fnName) => [label('tool', 'Searching tools', firstQuery(args.queries), '🔎', fnName, '')]
}

/** `json.loads(arguments or "{}")`, `{}` for a non-object; JSON that JS reads differently is Python's. */
function bridgeArgs(raw: unknown): Args {
  if (raw === undefined || raw === null || raw === '') {
    return {}
  }

  if (typeof raw !== 'string') {
    return {}
  }

  try {
    const parsed: unknown = JSON.parse(raw)

    return isRecord(parsed) ? parsed : {}
  } catch {
    throw new InexactLabel()
  }
}

function callId(value: unknown): string {
  return truthy(value) ? pyStr(value) : ''
}

export function bridgeToolCallLabels(toolCalls: unknown): BridgeLabelResult {
  const out: ToolCallLabels = {}

  try {
    for (const call of Array.isArray(toolCalls) ? toolCalls : []) {
      const record = isRecord(call) ? call : {}
      const fn = isRecord(record.function) ? record.function : {}
      const id = callId(record.id)
      const labeler = id && typeof fn.name === 'string' ? BRIDGE_LABELERS[fn.name] : undefined
      const labels = labeler ? labeler(bridgeArgs(fn.arguments), fn.name as string) : []

      if (labels.length > 0) {
        out[id] = labels
      }
    }
  } catch (error) {
    if (error instanceof InexactLabel) {
      return { exact: false, labels: null }
    }

    throw error
  }

  return { exact: true, labels: Object.keys(out).length > 0 ? out : null }
}
