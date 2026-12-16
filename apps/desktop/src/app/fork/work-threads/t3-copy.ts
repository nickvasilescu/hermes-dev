import { type BundledLocale, isBundledLocale, useI18n } from '@/i18n'

const keys = [
  'create',
  'title',
  'task',
  'select',
  'start',
  'stop',
  'queue',
  'steer',
  'resume',
  'approve',
  'deny',
  'answer',
  'diff',
  'settle',
  'unsettle',
  'snooze',
  'unsnooze',
  'filed',
  'offline',
  'check',
  'blocked',
  'interrupted',
  'completed',
  'running',
  'queued',
  'review',
  'failed',
  'accepted',
  'noChanges',
  'worktree'
] as const

type Copy = Record<(typeof keys)[number], string>
function labels(value: string): Copy {
  const words = value.split('|')
  return Object.fromEntries(keys.map((key, i) => [key, words[i]])) as Copy
}

const copy: Record<BundledLocale, Copy> = {
  en: labels(
    'New task|Title|Instructions|Choose a model and effort|Start|Stop|Queue|Steer|Resume|Approve once|Deny|Answer|Review changes|Settle|Reopen|Snooze 1h|Wake|Filed|T3 unavailable. Check pairing and provider access.|Not confirmed. Check this thread before retrying.|Needs you|Interrupted|Completed|Working|Queued|Review|Failed|Accepted, not yet verified|No changes|Worktree'
  ),
  fr: labels(
    'Nouvelle tâche|Titre|Instructions|Choisir modèle et effort|Démarrer|Arrêter|Ajouter à la file|Guider|Reprendre|Autoriser une fois|Refuser|Répondre|Voir les modifications|Classer|Rouvrir|Reporter 1 h|Réactiver|Classé|T3 indisponible. Vérifiez la connexion et les accès.|Non confirmé. Vérifiez le fil avant de réessayer.|Action requise|Interrompu|Terminé|En cours|En attente|À vérifier|Échec|Accepté, non vérifié|Aucun changement|Arbre de travail'
  ),
  de: labels(
    'Neue Aufgabe|Titel|Anweisungen|Modell und Aufwand wählen|Starten|Stoppen|Einreihen|Lenken|Fortsetzen|Einmal erlauben|Ablehnen|Antworten|Änderungen prüfen|Ablegen|Öffnen|1 Std. später|Aktivieren|Abgelegt|T3 nicht verfügbar. Kopplung und Zugriff prüfen.|Nicht bestätigt. Vor erneutem Versuch prüfen.|Aktion nötig|Unterbrochen|Fertig|Aktiv|Eingereiht|Prüfen|Fehler|Angenommen, nicht bestätigt|Keine Änderungen|Arbeitsbaum'
  ),
  es: labels(
    'Nueva tarea|Título|Instrucciones|Elige modelo y esfuerzo|Iniciar|Parar|Encolar|Guiar|Reanudar|Permitir una vez|Denegar|Responder|Revisar cambios|Archivar|Reabrir|Posponer 1 h|Activar|Archivadas|T3 no disponible. Comprueba enlace y acceso.|Sin confirmar. Revisa el hilo antes de reintentar.|Requiere atención|Interrumpido|Terminado|En curso|En cola|Revisar|Error|Aceptado, sin verificar|Sin cambios|Árbol de trabajo'
  ),
  ja: labels(
    '新しいタスク|タイトル|指示|モデルと強度を選択|開始|停止|キューに追加|方向修正|再開|一度だけ許可|拒否|回答|変更を確認|整理|再度開く|1時間後|戻す|整理済み|T3に接続できません。連携と権限を確認してください。|未確認です。再試行の前にスレッドを確認してください。|要対応|中断|完了|作業中|待機中|確認|失敗|受理済み、未確認|変更なし|作業ツリー'
  ),
  zh: labels(
    '新任务|标题|指令|选择模型和推理强度|开始|停止|加入队列|引导|继续|允许一次|拒绝|回答|查看更改|归档|重新打开|稍后 1 小时|唤醒|已归档|T3 不可用。请检查配对和权限。|尚未确认。重试前请检查会话。|需要处理|已中断|已完成|工作中|排队中|待审核|失败|已接受，尚未验证|无更改|工作树'
  ),
  'zh-hant': labels(
    '新任務|標題|指令|選擇模型及推理強度|開始|停止|排隊|引導|繼續|允許一次|拒絕|回答|檢查變更|歸檔|重新開啟|延後 1 小時|喚醒|已歸檔|T3 無法使用。請檢查配對及權限。|尚未確認。重試前請檢查對話。|需要處理|已中斷|已完成|工作中|排隊中|待審查|失敗|已接受，尚未驗證|無變更|工作樹'
  ),
  ru: labels(
    'Новая задача|Название|Задание|Выберите модель и усилие|Запустить|Остановить|В очередь|Направить|Продолжить|Разрешить один раз|Отклонить|Ответить|Проверить изменения|Убрать|Открыть|Отложить на час|Вернуть|Убрано|T3 недоступен. Проверьте подключение и доступ.|Не подтверждено. Проверьте ветку перед повтором.|Нужен ответ|Прервано|Готово|В работе|В очереди|Проверка|Ошибка|Принято, не проверено|Нет изменений|Рабочее дерево'
  ),
  ar: labels(
    'مهمة جديدة|العنوان|التعليمات|اختر النموذج والجهد|ابدأ|إيقاف|إضافة للطابور|توجيه|استئناف|السماح مرة|رفض|إجابة|مراجعة التغييرات|حفظ|إعادة فتح|تأجيل ساعة|إيقاظ|محفوظ|تعذر الوصول إلى T3. تحقق من الاقتران والصلاحيات.|لم يتم التأكيد. راجع المحادثة قبل المحاولة مجددًا.|تحتاجك|انقطعت|اكتملت|قيد العمل|في الطابور|مراجعة|فشلت|قُبلت ولم تُتحقق بعد|لا تغييرات|شجرة العمل'
  )
}

export function useT3Copy() {
  const { locale } = useI18n()
  return copy[isBundledLocale(locale) ? locale : 'en']
}
