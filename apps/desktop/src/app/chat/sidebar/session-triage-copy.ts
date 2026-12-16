/** Settle & Snooze copy. English only for now; other bundled locales fall back to it. */
export interface SessionTriageCopy {
  settle: string
  settleShortcut: string
  unsettle: string
  snooze: string
  snoozeUntil: string
  unsnooze: string
  presets: Record<'hour' | 'threeHours' | 'tomorrow' | 'nextWeek', string>
  indefinite: string
  settledShelf: string
  snoozedShelf: string
  undo: string
  settledToast: (count: number) => string
  snoozedToast: (count: number) => string
  unsettledToast: (count: number) => string
  unsnoozedToast: (count: number) => string
  wakesAt: (label: string) => string
  /** Shelved chats with a result you have not opened (background jobs finish into the shelf). */
  newResults: (count: number) => string
}

const chats = (count: number) => (count === 1 ? '1 chat' : `${count} chats`)

export const SESSION_TRIAGE_COPY: SessionTriageCopy = {
  settle: 'Settle',
  settleShortcut: 'Done for now: stays in Settled until you write to it, it needs you, or a run fails',
  unsettle: 'Move back to chats',
  snooze: 'Snooze',
  snoozeUntil: 'Snooze until',
  unsnooze: 'Unsnooze',
  presets: { hour: '1 hour', threeHours: '3 hours', tomorrow: 'Tomorrow', nextWeek: 'Next week' },
  indefinite: 'Until I wake it',
  settledShelf: 'Settled',
  snoozedShelf: 'Snoozed',
  undo: 'Undo',
  settledToast: count => `Settled ${chats(count)}`,
  snoozedToast: count => `Snoozed ${chats(count)}`,
  unsettledToast: count => `Moved ${chats(count)} back`,
  unsnoozedToast: count => `Woke ${chats(count)}`,
  wakesAt: label => `wakes ${label}`,
  newResults: count => `${count} new`
}

export function useSessionTriageCopy(): SessionTriageCopy {
  return SESSION_TRIAGE_COPY
}

const wakeTimeFmt = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' })
const wakeWeekdayFmt = new Intl.DateTimeFormat(undefined, { weekday: 'short' })
const wakeMonthDayFmt = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short' })

/** "9:00": the time of day alone (a shared formatter; `toLocaleTimeString` builds one per call). */
export function formatWakeTime(until: number): string {
  return wakeTimeFmt.format(new Date(until))
}

/** "12:44", "Tomorrow 9:00", "Mon 9:00", "Dec 20". */
export function formatWake(until: number, now: number): string {
  const date = new Date(until)
  const today = new Date(now)
  const time = wakeTimeFmt.format(date)
  const dayDiff = Math.round(
    (new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime() -
      new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime()) /
      86_400_000
  )

  if (dayDiff === 0) {
    return time
  }

  if (dayDiff === 1) {
    return `Tomorrow ${time}`
  }

  if (dayDiff < 7) {
    return `${wakeWeekdayFmt.format(date)} ${time}`
  }

  return wakeMonthDayFmt.format(date)
}
