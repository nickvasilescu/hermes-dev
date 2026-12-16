'use client'

import { Kbd } from '@/components/ui/kbd'
import { cn } from '@/lib/utils'
import { bareChoice, RECOMMENDED_LABEL } from '@/store/clarify'

export const letterFor = (index: number): string => String.fromCharCode(65 + index)

export interface ParsedChoiceDisplay {
  description: null | string
  preview: null | string
  recommended: boolean
  title: string
}

const FENCED_PREVIEW_RE = /```[^\n]*\n([\s\S]*?)```/

/**
 * Split a clarify option into primary title, optional muted description subtext, and optional
 * monospace preview block (after bb's QuestionForm), while leaving the raw wire answer intact.
 */
export function parseChoiceDisplay(choice: string): ParsedChoiceDisplay {
  const recommended = choice.endsWith(RECOMMENDED_LABEL)
  const bare = bareChoice(choice)

  if (bare.includes('\n')) {
    const lines = bare.split(/\r\n?|\n/)
    const title = (lines[0] ?? '').trim()
    const restRaw = lines.slice(1).join('\n').trim()

    if (!restRaw) {
      return { description: null, preview: null, recommended, title: title || bare }
    }

    const fenceMatch = FENCED_PREVIEW_RE.exec(restRaw)

    if (fenceMatch) {
      const preview = fenceMatch[1].replace(/\n$/, '')
      const description = restRaw.replace(fenceMatch[0], '').trim() || null

      return { description, preview, recommended, title: title || bare }
    }

    const restLines = lines.slice(1).filter(line => line.trim().length > 0)
    const allIndented = restLines.length > 0 && restLines.every(line => /^ {2,}|\t/.test(line))

    if (allIndented) {
      const preview = restLines.map(line => line.replace(/^(?: {2}|\t)/, '')).join('\n')

      return { description: null, preview, recommended, title: title || bare }
    }

    return { description: restRaw, preview: null, recommended, title: title || bare }
  }

  const emDash = bare.indexOf(' — ')

  if (emDash > 0 && emDash <= 64) {
    const title = bare.slice(0, emDash).trim()
    const description = bare.slice(emDash + 3).trim()

    if (title && description) {
      return { description, preview: null, recommended, title }
    }
  }

  return { description: null, preview: null, recommended, title: bare }
}

// The backend tags the agent's preferred option (`mark_recommended`); the card
// renders the title first, optional muted description / monospace preview below.
export function ChoiceLabel({ choice }: { choice: string }) {
  const { description, preview, recommended, title } = parseChoiceDisplay(choice)

  return (
    <span className="flex flex-col gap-0.5">
      <span className={cn(description || preview ? 'font-medium text-(--ui-text-primary)' : undefined)}>
        {title}
        {recommended && (
          <>
            {' '}
            <span className="font-normal text-(--ui-text-tertiary)">{RECOMMENDED_LABEL}</span>
          </>
        )}
      </span>
      {description && (
        <span className="text-xs leading-snug text-(--ui-text-tertiary)" data-clarify-choice-desc="">
          {description}
        </span>
      )}
      {preview && (
        <pre
          className="mt-0.5 max-h-28 overflow-auto whitespace-pre-wrap rounded border border-(--ui-stroke-tertiary) bg-(--ui-bg-tertiary)/50 px-2 py-1 font-mono text-[0.72rem] leading-snug text-(--ui-text-secondary)"
          data-clarify-choice-preview=""
        >
          {preview}
        </pre>
      )}
    </span>
  )
}

export const OPTION_ROW_CLASS =
  'flex w-full items-start gap-2 rounded-[0.25rem] px-1.5 py-1 text-left disabled:cursor-not-allowed disabled:opacity-50'

export function KeyBadge({
  char,
  disabled,
  preview,
  selected
}: {
  char: string
  disabled?: boolean
  preview?: boolean
  selected: boolean
}) {
  // The "Other" row is a <label>, which has no :disabled state of its own —
  // dim its badge alongside the disabled textarea so it matches the options.
  return (
    <Kbd
      className={cn(
        'mt-px',
        disabled && 'opacity-50',
        selected && 'border-primary bg-primary text-white shadow-none',
        !selected && preview && 'border-primary text-primary shadow-none'
      )}
      size="sm"
    >
      {char}
    </Kbd>
  )
}

/** A letter-badged option row. */
export function ChoiceButton({
  active = false,
  char,
  choice,
  disabled,
  keyShortcuts,
  onClick,
  selected
}: {
  active?: boolean
  char: string
  choice: string
  disabled?: boolean
  keyShortcuts?: string
  onClick: () => void
  selected?: boolean
}) {
  // `active` is the keyboard cursor on the live card (arrow-key navigation);
  // it highlights the row and previews its key badge.
  return (
    <button
      aria-current={active || undefined}
      aria-keyshortcuts={keyShortcuts}
      aria-pressed={selected}
      className={cn(
        OPTION_ROW_CLASS,
        'text-(--ui-text-secondary) hover:bg-(--chrome-action-hover) hover:text-(--ui-text-primary)',
        active && 'bg-(--chrome-action-hover) text-(--ui-text-primary)',
        selected && 'text-(--ui-text-primary)'
      )}
      data-choice
      data-highlighted={active || undefined}
      disabled={disabled}
      onClick={onClick}
      type="button"
    >
      <KeyBadge char={char} preview={active} selected={Boolean(selected)} />
      <span className="flex-1 wrap-anywhere">
        <ChoiceLabel choice={choice} />
      </span>
    </button>
  )
}
