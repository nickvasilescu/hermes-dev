import { type BundledLocale, isBundledLocale, useI18n } from '@/i18n'

interface TurnCopy {
  working: (duration: string) => string
  stopped: (duration: string) => string
}

const labels: Record<BundledLocale, TurnCopy> = {
  en: { working: d => `Working for ${d}`, stopped: d => `You stopped after ${d}` },
  zh: { working: d => `已工作 ${d}`, stopped: d => `你在 ${d} 后停止了回复` },
  'zh-hant': { working: d => `已工作 ${d}`, stopped: d => `你在 ${d} 後停止了回覆` },
  ja: { working: d => `作業中 · ${d}`, stopped: d => `${d} 後に停止しました` },
  ar: { working: d => `يعمل منذ ${d}`, stopped: d => `أوقفت الرد بعد ${d}` },
  ru: { working: d => `Работаю ${d}`, stopped: d => `Вы остановили ответ через ${d}` },
  fr: { working: d => `En cours depuis ${d}`, stopped: d => `Vous avez arrêté après ${d}` },
  de: { working: d => `Arbeitet seit ${d}`, stopped: d => `Nach ${d} von dir gestoppt` },
  es: { working: d => `Trabajando desde hace ${d}`, stopped: d => `Detuviste la respuesta tras ${d}` }
}

/** Fixed-width subunits keep the turn header stable at minute boundaries. */
export function formatTurnTime(elapsed: number) {
  const seconds = Math.max(0, Math.floor(elapsed))
  const minutes = Math.floor(seconds / 60)
  if (!minutes) {
    return `${seconds}s`
  }
  if (minutes < 60) {
    return `${minutes}m ${String(seconds % 60).padStart(2, '0')}s`
  }
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
}

export function useTurnCopy() {
  const { locale } = useI18n()

  return isBundledLocale(locale) ? labels[locale] : labels.en
}
