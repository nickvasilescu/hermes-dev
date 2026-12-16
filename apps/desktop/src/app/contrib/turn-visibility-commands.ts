import { PALETTE_AREA, type PaletteContribution } from '@/app/command-palette/contrib'
import { turnVisibilityCopy } from '@/app/settings/turn-visibility-copy'
import { registry } from '@/contrib/registry'
import { getRuntimeI18nLocale, subscribeRuntimeI18nLocale } from '@/i18n/runtime'
import { type KeybindContribution, KEYBINDS_AREA } from '@/lib/keybinds/actions'
import { notify } from '@/store/notifications'
import { $portalShell } from '@/store/shell-variant'
import { $turnVisibility, cycleTurnVisibility } from '@/store/turn-visibility'

const id = 'view.cycleTurnVisibility'

function registerCommands() {
  const copy = turnVisibilityCopy(getRuntimeI18nLocale())
  const detail = () => copy.modes[$turnVisibility.get()]

  return registry.registerMany([
    {
      id,
      area: PALETTE_AREA,
      data: {
        id,
        action: id,
        label: copy.cycle,
        detail,
        detailVariant: 'state',
        keepOpen: true,
        keywords: [copy.label, ...Object.values(copy.modes), 'activity', 'zen'],
        run: cycleTurnVisibility
      } satisfies PaletteContribution
    },
    {
      id,
      area: KEYBINDS_AREA,
      data: {
        id,
        label: copy.cycle,
        defaults: ['mod+alt+z'],
        run: () => {
          cycleTurnVisibility()
          notify({ id, message: `${copy.label}: ${detail()}`, durationMs: 2000 })
        }
      } satisfies KeybindContribution
    }
  ])
}

/** Register both doors together so classic neither lists the command nor claims its chord. */
export function installTurnVisibilityCommands(): () => void {
  let dispose: (() => void) | undefined
  const sync = () => {
    dispose?.()
    dispose = $portalShell.get() ? registerCommands() : undefined
  }
  const stopShell = $portalShell.subscribe(sync)
  const stopLocale = subscribeRuntimeI18nLocale(sync)

  return () => {
    stopShell()
    stopLocale()
    dispose?.()
  }
}
