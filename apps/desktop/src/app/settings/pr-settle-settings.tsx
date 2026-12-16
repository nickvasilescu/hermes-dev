import { useStore } from '@nanostores/react'
import { useEffect } from 'react'

import { notifyError } from '@/store/notifications'
import {
  $prSettleConfigs,
  loadPrSettleConfig,
  type PrSettleConfig,
  prSettleScopeKey,
  savePrSettleRule
} from '@/store/pr-settle-config'
import { $activeGatewayProfile } from '@/store/profile'

import { ComposerShipBarSetting } from './composer-ship-bar-setting'
import { ToggleRow } from './primitives'
import { SettingsCard, SettingsGroup } from './settings-card'
import { TurnEndPanelsSetting } from './turn-end-panels-setting'

/** Settings → Sessions → Pull requests. */
export function PullRequestSettings() {
  return (
    <SettingsGroup title="Pull requests">
      <SettingsCard>
        <PrSettleSettings />
        <ComposerShipBarSetting />
        <TurnEndPanelsSetting />
      </SettingsCard>
    </SettingsGroup>
  )
}

/** The profile's PR settle rules (config.yaml `sessions.settle_on_pr_close` / `keep_chats_with_pr`),
 *  shared with the CLI and the gateway's own PR watcher. */
export function PrSettleSettings() {
  const profile = useStore($activeGatewayProfile) || 'default'
  const scope = { connectionId: '', profile }
  const configs = useStore($prSettleConfigs)

  useEffect(() => {
    void loadPrSettleConfig({ connectionId: '', profile })
  }, [profile])

  const config = configs[prSettleScopeKey(scope)]

  // Unread (or unreadable) config: no switches rather than wrong ones.
  if (!config) {
    return null
  }

  const save = (rule: keyof PrSettleConfig, value: boolean) =>
    void savePrSettleRule(scope, rule, value).catch(err => notifyError(err, "Couldn't save the pull request setting"))

  return (
    <>
      <ToggleRow
        checked={config.settleOnPrClose && !config.keepChatsWithPr}
        description="When a chat's pull request merges or closes, the chat moves to Settled. A chat that is working or waiting on you stays until it's done. Also applies to the gateway."
        disabled={config.keepChatsWithPr}
        label="Settle chats when their PR merges or closes"
        onChange={next => save('settleOnPrClose', next)}
      />
      <ToggleRow
        checked={config.keepChatsWithPr}
        description="A chat with a pull request stays in your chats until you settle it yourself."
        label="Keep chats with a PR"
        onChange={next => save('keepChatsWithPr', next)}
      />
    </>
  )
}
