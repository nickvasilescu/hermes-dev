import { type BundledLocale, isBundledLocale } from '@/i18n'
import type { TurnVisibility } from '@/store/turn-visibility'

interface TurnVisibilityCopy {
  cycle: string
  label: string
  description: string
  modes: Record<TurnVisibility, string>
}

const COPY: Record<BundledLocale, TurnVisibilityCopy> = {
  en: {
    cycle: 'Cycle tool call visibility',
    label: 'Tool calls in chat',
    description: 'Zen also hides intermediate replies. Approvals, questions and errors always stay visible.',
    modes: { all: 'Show all', 'hide-successful': 'Hide successful', 'hide-all': 'Hide all', zen: 'Zen' }
  },
  zh: {
    cycle: '切换工具调用显示模式',
    label: '对话中的工具调用',
    description: '禅模式还会隐藏中间回复。审批请求、提问和错误始终显示。',
    modes: { all: '全部显示', 'hide-successful': '隐藏成功的调用', 'hide-all': '全部隐藏', zen: '禅模式' }
  },
  'zh-hant': {
    cycle: '切換工具呼叫顯示模式',
    label: '對話中的工具呼叫',
    description: '禪模式也會隱藏中間回覆。核准請求、提問和錯誤一律顯示。',
    modes: { all: '全部顯示', 'hide-successful': '隱藏成功的呼叫', 'hide-all': '全部隱藏', zen: '禪模式' }
  },
  ja: {
    cycle: 'ツール呼び出しの表示を切り替える',
    label: 'チャット内のツール呼び出し',
    description: '禅モードでは途中の返信も非表示になります。承認依頼、質問、エラーは常に表示されます。',
    modes: { all: 'すべて表示', 'hide-successful': '成功した呼び出しを隠す', 'hide-all': 'すべて隠す', zen: '禅モード' }
  },
  ar: {
    cycle: 'تبديل وضع عرض استدعاءات الأدوات',
    label: 'استدعاءات الأدوات في المحادثة',
    description: 'يخفي وضع Zen الردود الوسيطة أيضًا. تظل طلبات الموافقة والأسئلة والأخطاء ظاهرة دائمًا.',
    modes: { all: 'إظهار الكل', 'hide-successful': 'إخفاء الناجحة', 'hide-all': 'إخفاء الكل', zen: 'Zen' }
  },
  ru: {
    cycle: 'Сменить режим показа вызовов инструментов',
    label: 'Вызовы инструментов в чате',
    description:
      'Режим «Дзен» также скрывает промежуточные ответы. Запросы на подтверждение, вопросы и ошибки видны всегда.',
    modes: { all: 'Показать все', 'hide-successful': 'Скрыть успешные', 'hide-all': 'Скрыть все', zen: 'Дзен' }
  },
  fr: {
    cycle: 'Changer l’affichage des appels d’outils',
    label: 'Appels d’outils dans la discussion',
    description:
      'Le mode Zen masque aussi les réponses intermédiaires. Les demandes d’approbation, questions et erreurs restent visibles.',
    modes: { all: 'Tout afficher', 'hide-successful': 'Masquer les réussites', 'hide-all': 'Tout masquer', zen: 'Zen' }
  },
  de: {
    cycle: 'Anzeige der Werkzeugaufrufe wechseln',
    label: 'Werkzeugaufrufe im Chat',
    description: 'Zen blendet auch Zwischenantworten aus. Freigabeanfragen, Fragen und Fehler bleiben immer sichtbar.',
    modes: {
      all: 'Alle anzeigen',
      'hide-successful': 'Erfolgreiche ausblenden',
      'hide-all': 'Alle ausblenden',
      zen: 'Zen'
    }
  },
  es: {
    cycle: 'Cambiar la visibilidad de las llamadas a herramientas',
    label: 'Llamadas a herramientas en el chat',
    description:
      'Zen también oculta las respuestas intermedias. Las solicitudes de aprobación, las preguntas y los errores siempre se muestran.',
    modes: { all: 'Mostrar todas', 'hide-successful': 'Ocultar exitosas', 'hide-all': 'Ocultar todas', zen: 'Zen' }
  }
}

export function turnVisibilityCopy(locale: string): TurnVisibilityCopy {
  return COPY[isBundledLocale(locale) ? locale : 'en']
}
