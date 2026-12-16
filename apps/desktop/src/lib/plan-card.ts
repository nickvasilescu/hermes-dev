/**
 * Pure parsing, preview, export and detection helpers for first-class Plan cards
 * (after T3 Code's `proposedPlan.ts` + bb's `PlanReviewRequestBanner`).
 */

const PLAN_COLLAPSE_CHARS = 900
const PLAN_COLLAPSE_LINES = 20
const PLAN_HEADING_RE = /^#{1,3}\s+(.+)$/m
const PLAN_TITLE_KEYWORDS_RE = /\b(plan|roadmap|proposal|rollout)\b/i
const PLAN_FENCE_RE = /^```plan\b/im
const NUMBERED_STEP_RE = /^\s*\d+\.\s+\S/gm
const CHECKLIST_STEP_RE = /^\s*[-*]\s+\[[ xX]\]\s+\S/gm
const PHASE_HEADING_RE = /^#{2,4}\s+(?:step|phase|wave|stage|part|commit)\b/gim

/** Extract the plan's display title from its first heading, else a sensible default. */
export function extractPlanTitle(markdown: string): string {
  const match = PLAN_HEADING_RE.exec(markdown.trim())

  if (!match) {
    return 'Implementation plan'
  }

  const cleaned = match[1]
    .replace(/[*_`~]+/g, '')
    .replace(/\s+#+\s*$/, '')
    .trim()

  return cleaned || 'Implementation plan'
}

/** Drop a leading `#`/`##` heading that duplicates the title already shown in the card header. */
export function stripPlanLeadingTitle(markdown: string): string {
  const trimmed = markdown.trim()
  const lines = trimmed.split(/\r\n?|\n/)

  if (lines.length > 1 && /^#{1,3}\s+\S/.test(lines[0] ?? '')) {
    return lines.slice(1).join('\n').trimStart()
  }

  return trimmed
}

/** Slugified `.md` filename for downloading or saving a plan into the workspace. */
export function planFilename(markdown: string): string {
  const slug = extractPlanTitle(markdown)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/, '')

  return `${slug || 'plan'}.md`
}

export function shouldCollapsePlan(markdown: string): boolean {
  const trimmed = markdown.trim()

  return trimmed.length > PLAN_COLLAPSE_CHARS || trimmed.split(/\r\n?|\n/).length > PLAN_COLLAPSE_LINES
}

/** Build a valid markdown slice for the collapsed preview, closing any open fence cleanly. */
export function collapsedPlanPreview(markdown: string, maxLines = 10): string {
  const lines = stripPlanLeadingTitle(markdown).split(/\r\n?|\n/)

  if (lines.length <= maxLines) {
    return lines.join('\n')
  }

  const head = lines.slice(0, maxLines)
  const fenceCount = head.filter(line => /^\s*```/.test(line)).length

  if (fenceCount % 2 === 1) {
    head.push('```')
  }

  return head.join('\n')
}

export function hasPlanFence(markdown: string): boolean {
  return PLAN_FENCE_RE.test(markdown)
}

/**
 * Conservative detector for plain-markdown replies that are formal implementation plans
 * (so real plans Hermes writes get Implement / Revise / Save buttons without false positives
 * on ordinary answers or lists).
 */
export function looksLikeStructuredPlan(markdown: string): boolean {
  const text = markdown.trim()

  if (text.length < 240 || hasPlanFence(text)) {
    return false
  }

  const headingMatch = PLAN_HEADING_RE.exec(text)

  if (!headingMatch || !PLAN_TITLE_KEYWORDS_RE.test(headingMatch[1] ?? '')) {
    return false
  }

  const numbered = text.match(NUMBERED_STEP_RE)?.length ?? 0
  const checklist = text.match(CHECKLIST_STEP_RE)?.length ?? 0
  const phases = text.match(PHASE_HEADING_RE)?.length ?? 0

  return numbered >= 3 || checklist >= 3 || phases >= 2
}
