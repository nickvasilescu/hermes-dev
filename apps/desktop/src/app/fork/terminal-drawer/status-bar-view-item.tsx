// Fork-only (FORK.md): the status bar's open/close row in the chat bar's View menu. The bar's
// bottom-panel glyph moved up to the chat bar as the terminal drawer's toggle (T3 Code), so the
// collapsed bar no longer floats a button in the window's corner; this row brings it back.
import { useStore } from '@nanostores/react'

import { Codicon } from '@/components/ui/codicon'
import { DropdownMenuItem } from '@/components/ui/dropdown-menu'
import { $portalStatusBarOpen, togglePortalStatusBarOpen } from '@/store/portal-status-bar'

export function StatusBarViewMenuItem() {
  const open = useStore($portalStatusBarOpen)

  return (
    <DropdownMenuItem onSelect={() => togglePortalStatusBarOpen()}>
      <Codicon name="layout-statusbar" />
      <span className="flex-1">Status bar</span>
      {open && <Codicon className="text-(--portal-text-brand)" name="check" size="0.8125rem" />}
    </DropdownMenuItem>
  )
}
