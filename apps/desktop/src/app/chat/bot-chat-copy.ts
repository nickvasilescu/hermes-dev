import { type BundledLocale, isBundledLocale, useI18n } from '@/i18n'

interface ChatCopy {
  details: string
  message: (name: string) => string
}

const labels: Record<BundledLocale, ChatCopy> = {
  en: { details: 'Show work details', message: name => `Message ${name}` },
  ar: { details: 'عرض تفاصيل العمل', message: name => `مراسلة ${name}` },
  de: { details: 'Arbeitsdetails anzeigen', message: name => `Nachricht an ${name}` },
  es: { details: 'Mostrar detalles del trabajo', message: name => `Mensaje para ${name}` },
  fr: { details: 'Afficher les détails du travail', message: name => `Message à ${name}` },
  ja: { details: '作業の詳細を表示', message: name => `${name} にメッセージを送る` },
  ru: { details: 'Показывать подробности работы', message: name => `Сообщение для ${name}` },
  zh: { details: '显示工作详情', message: name => `给 ${name} 发消息` },
  'zh-hant': { details: '顯示工作詳情', message: name => `傳訊息給 ${name}` }
}

export function useBotChatCopy() {
  const { locale } = useI18n()
  return isBundledLocale(locale) ? labels[locale] : labels.en
}
