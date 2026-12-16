import { runtimeTranslations } from '@/i18n'
import { ensureBotMetadata } from '@/plugins/hermes-bots/canonical-chat'
import type { BotMetaSnapshot } from '@/plugins/hermes-bots/data'
import { saveBotMeta } from '@/plugins/hermes-bots/data'
import { isBotPinned } from '@/plugins/hermes-bots/hidden-bots'
import { botsText } from '@/plugins/hermes-bots/i18n'
import { displayName } from '@/plugins/hermes-bots/labels'
import { botRosterMeta } from '@/plugins/hermes-bots/routing'
import type { RosterRow } from '@/plugins/hermes-bots/types'
import { notify, notifyError } from '@/store/notifications'

/** Only the local default starts pinned. Never write a default: false is a real choice. */
export function sidebarAgentPinned(bot: RosterRow, meta: BotMetaSnapshot): boolean {
  if (botRosterMeta(bot, meta)?.pinned !== undefined) {
    return isBotPinned(bot, meta)
  }

  const connection = bot.route?.connectionId || bot.connectionId

  return bot.name === 'default' && (connection ? connection === 'local' : !bot.remoteSource)
}

/** Both sidebar views edit the profile, not a session pin or a second window-local list. */
export async function setSidebarAgentPinned(bot: RosterRow, pinned: boolean) {
  const b = botsText().bot

  try {
    const current = await ensureBotMetadata(bot)
    const name = displayName(bot, current)
    const { serverOutcome } = await saveBotMeta(bot, { pinned })

    if (serverOutcome === 'failed' || serverOutcome === 'unreachable') {
      notify({ kind: 'warning', message: runtimeTranslations().simplifiedAgents.pinSyncFailed })

      return
    }

    notify({ kind: 'info', message: pinned ? b.pinnedToast(name) : b.unpinnedToast(name) })
  } catch (error) {
    notifyError(error, b.metadataLoadFailed)
  }
}
