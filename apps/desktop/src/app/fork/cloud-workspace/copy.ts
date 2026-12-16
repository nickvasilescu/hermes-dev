import { isBundledLocale, useI18n } from '@/i18n'
import type { BundledLocale } from '@/i18n/types'

const en = {
  browse: 'Browse files',
  truncated: 'Truncated result',
  cost: 'This may wake the cloud workspace and incur charges.'
}

const copy: Record<BundledLocale, typeof en> = {
  en,
  ar: {
    browse: 'تصفح الملفات',
    truncated: 'نتيجة مقتطعة',
    cost: 'قد يؤدي هذا إلى تشغيل مساحة العمل السحابية وتكبد رسوم.'
  },
  de: {
    browse: 'Dateien durchsuchen',
    truncated: 'Gekürztes Ergebnis',
    cost: 'Dies kann den Cloud-Arbeitsbereich starten und Kosten verursachen.'
  },
  es: {
    browse: 'Explorar archivos',
    truncated: 'Resultado truncado',
    cost: 'Esto puede activar el espacio de trabajo en la nube y generar cargos.'
  },
  fr: {
    browse: 'Parcourir les fichiers',
    truncated: 'Résultat tronqué',
    cost: 'Cette action peut réveiller l’espace cloud et entraîner des frais.'
  },
  ja: {
    browse: 'ファイルを参照',
    truncated: '一部のみ表示',
    cost: 'クラウド環境が起動し、料金が発生する場合があります。'
  },
  ru: { browse: 'Обзор файлов', truncated: 'Результат сокращён', cost: 'Запуск облачной среды может повлечь расходы.' },
  zh: { browse: '浏览文件', truncated: '结果已截断', cost: '此操作可能会唤醒云工作区并产生费用。' },
  'zh-hant': { browse: '瀏覽檔案', truncated: '結果已截斷', cost: '此操作可能會喚醒雲端工作區並產生費用。' }
}

const review: Record<BundledLocale, string> = {
  ar: 'مراجعة التغييرات',
  de: 'Änderungen prüfen',
  en: 'Review changes',
  es: 'Revisar cambios',
  fr: 'Vérifier les modifications',
  ja: '変更を確認',
  ru: 'Проверить изменения',
  zh: '审查更改',
  'zh-hant': '檢閱變更'
}

const publish = {
  en: {
    workspace: 'Cloud workspace',
    ship: 'Ship',
    prTitle: 'PR title',
    confirm: 'Commit, push & create PR',
    description: 'Commit all non-ignored changes, including new files, push the branch and create a pull request?',
    shipError: 'Could not verify the pull request. Check base branch protection and review again before retrying.'
  },
  ar: {
    workspace: 'مساحة العمل السحابية',
    ship: 'نشر',
    prTitle: 'عنوان طلب السحب',
    confirm: 'تثبيت ودفع وإنشاء طلب سحب',
    description: 'تثبيت جميع التغييرات غير المتجاهلة، بما فيها الملفات الجديدة، ودفع الفرع وإنشاء طلب سحب؟',
    shipError: 'تعذر التحقق من طلب السحب. تحقق من حماية الفرع الأساسي وراجع التغييرات قبل إعادة المحاولة.'
  },
  de: {
    workspace: 'Cloud-Arbeitsbereich',
    ship: 'Veröffentlichen',
    prTitle: 'PR-Titel',
    confirm: 'Commit, Push und PR erstellen',
    description:
      'Alle nicht ignorierten Änderungen einschließlich neuer Dateien committen, den Branch pushen und einen Pull Request erstellen?',
    shipError:
      'Pull Request nicht bestätigt. Vor dem nächsten Versuch den Schutz des Zielbranches und die Änderungen prüfen.'
  },
  es: {
    workspace: 'Espacio en la nube',
    ship: 'Publicar',
    prTitle: 'Título del PR',
    confirm: 'Confirmar, subir y crear PR',
    description:
      '¿Confirmar todos los cambios no ignorados, incluidos los archivos nuevos, subir la rama y crear un pull request?',
    shipError:
      'No se pudo verificar el pull request. Revisa la protección de la rama base y los cambios antes de reintentar.'
  },
  fr: {
    workspace: 'Espace cloud',
    ship: 'Publier',
    prTitle: 'Titre de la PR',
    confirm: 'Valider, pousser et créer la PR',
    description:
      'Valider toutes les modifications non ignorées, nouveaux fichiers compris, pousser la branche et créer une pull request ?',
    shipError:
      'Pull request non confirmée. Vérifiez la protection de la branche cible et les modifications avant de réessayer.'
  },
  ja: {
    workspace: 'クラウド環境',
    ship: '公開',
    prTitle: 'PR タイトル',
    confirm: 'コミット、プッシュして PR を作成',
    description: '新規ファイルを含む無視対象外のすべての変更をコミットし、ブランチをプッシュして PR を作成しますか？',
    shipError: 'PR を確認できません。再試行する前にベースブランチの保護と変更を確認してください。'
  },
  ru: {
    workspace: 'Облачная среда',
    ship: 'Опубликовать',
    prTitle: 'Заголовок PR',
    confirm: 'Сделать коммит, отправить и создать PR',
    description:
      'Включить в коммит все изменения, кроме игнорируемых, включая новые файлы, отправить ветку и создать PR?',
    shipError: 'Не удалось проверить PR. Проверьте защиту базовой ветки и изменения перед повторной попыткой.'
  },
  zh: {
    workspace: '云工作区',
    ship: '发布',
    prTitle: 'PR 标题',
    confirm: '提交、推送并创建 PR',
    description: '提交所有未忽略的更改（包括新文件），推送分支并创建 PR 吗？',
    shipError: '无法验证 PR。请检查基准分支保护设置并再次审查更改后重试。'
  },
  'zh-hant': {
    workspace: '雲端工作區',
    ship: '發佈',
    prTitle: 'PR 標題',
    confirm: '提交、推送並建立 PR',
    description: '要提交所有未忽略的變更（包括新檔案），推送分支並建立 PR 嗎？',
    shipError: '無法驗證 PR。請檢查基底分支保護設定並再次檢閱變更後重試。'
  }
}

const controls = {
  en: { pause: 'Pause', port: 'Port' },
  ar: { pause: 'إيقاف مؤقت', port: 'المنفذ' },
  de: { pause: 'Pausieren', port: 'Port' },
  es: { pause: 'Pausar', port: 'Puerto' },
  fr: { pause: 'Suspendre', port: 'Port' },
  ja: { pause: '一時停止', port: 'ポート' },
  ru: { pause: 'Приостановить', port: 'Порт' },
  zh: { pause: '暂停', port: '端口' },
  'zh-hant': { pause: '暫停', port: '連接埠' }
}

const localTerminal: Record<BundledLocale, string> = {
  en: 'To disconnect in the terminal, switch to a Local chat and check your connection.',
  ar: 'لقطع الاتصال عبر الطرفية، انتقل إلى محادثة محلية وتحقق من اتصالك.',
  de: 'Wechsle zum Trennen im Terminal zu einem lokalen Chat und prüfe deine Verbindung.',
  es: 'Para desconectarte desde la terminal, cambia a un chat local y comprueba la conexión.',
  fr: 'Pour vous déconnecter dans le terminal, passez à une discussion locale et vérifiez votre connexion.',
  ja: 'ターミナルで接続を解除するには、ローカルチャットに切り替えて接続を確認してください。',
  ru: 'Чтобы отключиться через терминал, перейдите в локальный чат и проверьте подключение.',
  zh: '要在终端中断开连接，请切换到本地聊天并检查连接。',
  'zh-hant': '若要在終端機中中斷連線，請切換至本機聊天並檢查連線。'
}

export function useCloudCopy() {
  const { locale, t } = useI18n()
  const language = isBundledLocale(locale) ? locale : 'en'

  return {
    ...copy[language],
    ...publish[language],
    ...controls[language],
    localTerminal: localTerminal[language],
    review: review[language],
    t
  }
}
