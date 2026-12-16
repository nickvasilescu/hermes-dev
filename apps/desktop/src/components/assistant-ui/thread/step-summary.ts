import { buildToolView, type ToolPart } from '@/components/assistant-ui/tool/fallback-model'
import { summarizeToolRun } from '@/components/assistant-ui/tool/run-summary'
import type { Translations } from '@/i18n/types'

import { activeCall, type Activity } from './turn-activity-plan'
import { CATEGORY_ICON, classifyWorkTool } from './turn-work-fold'

const order = ['edit', 'search', 'read', 'terminal', 'web', 'other'] as const

function category(tool: ToolPart) {
  return tool.toolName === 'edit_file' ? 'edit' : classifyWorkTool(tool.toolName)
}

function clause(group: ToolPart[], english: boolean) {
  const first = group[0]
  if (!english) {
    const title = buildToolView(first, '').title
    return group.length === 1 ? title : `${title} ×${group.length}`
  }
  if (group.length === 1) {
    return summarizeToolRun(group, false).replace(/^Explored /, first.toolName === 'read_file' ? 'Read ' : 'Searched ')
  }
  const count = group.length
  switch (category(first)) {
    case 'edit':
      return `Changed ${count} files`
    case 'read':
      return `Read ${count} files`
    case 'search':
      return `Searched files ${count} times`
    case 'terminal':
      return `Ran ${count} commands`
    case 'web':
      return `Performed ${count} web actions`
    case 'other':
      return `Used ${count} tools`
  }
}

/** Keep the highest-priority actions and count the remainder. Never split a
 * formatted label on punctuation: filenames and queries can contain commas. */
function summarize(calls: ToolPart[], locale: string): string {
  const groups = order.map(key => calls.filter(call => category(call) === key)).filter(group => group.length)
  const english = locale === 'en'
  const clauses = groups.slice(0, 2).map((group, i) => {
    const label = clause(group, english)

    return english && i ? label.charAt(0).toLowerCase() + label.slice(1) : label
  })
  const more = groups.slice(2).reduce((n, group) => n + group.length, 0)
  if (more) {
    clauses.push(english ? `${more} other action${more > 1 ? 's' : ''}` : `+${more}`)
  }

  return new Intl.ListFormat(locale, { type: 'conjunction' }).format(clauses)
}

export function stepSummary(
  entries: Activity[],
  live: boolean,
  locale: string,
  copy: Translations['assistant']['thread']
) {
  const latest = entries.at(-1)!
  const active = live ? entries.findLast(activeCall) : undefined
  const calls = entries.flatMap(entry => (entry.kind === 'tool' ? [entry.tool] : []))
  const preview = !active && latest.kind === 'thought' && (live || entries.length === 1) ? latest.preview : undefined
  const call = active?.kind === 'tool' ? active.tool : undefined
  const tool = call ?? calls.at(-1)
  const icon = tool && !preview ? CATEGORY_ICON[category(tool)] : 'thinking'
  const thought = entries.length > 1 ? `${copy.thought} (×${entries.length})` : copy.thought
  const label = call
    ? locale === 'en' && category(call) === 'edit'
      ? summarizeToolRun([call], true)
      : buildToolView(call, '').title
    : live
      ? copy.thinking
      : calls.length
        ? summarize(calls, locale)
        : thought

  return { icon, label, preview, call }
}
