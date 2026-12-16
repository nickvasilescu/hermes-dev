/**
 * Single-chat mode (fork): with the main zone's tab strip set to Never, the sidebar is the only way
 * between chats. One chat sits in front; every "open as a tab" door opens it in place instead, the
 * tab-strip "+" / ⌘T start a new chat like the sidebar's New chat, and chats left behind as hidden
 * tabs are closed when another chat comes to the front (single-chat-mode-watch.ts). Choosing Auto or
 * Always in Settings → Tab Strip restores tabs.
 *
 * Kept free of the layout store on purpose: open-session and the session menu read it, and their
 * suites mock that store partially. The watcher supplies the main zone's own strip choice.
 */
import type { TabStripMode } from '@/components/pane-shell/tree/model'

import { effectiveTabStripMode } from './tabstrip-prefs'

let readZoneStripMode: () => TabStripMode | undefined = () => undefined

/** The watcher's hook: how to read the main chat zone's own Tab Strip choice. */
export function setZoneStripModeReader(read: () => TabStripMode | undefined): () => void {
  readZoneStripMode = read

  return () => {
    if (readZoneStripMode === read) {
      readZoneStripMode = () => undefined
    }
  }
}

/** Whether the main chat zone runs without a tab strip: its own choice, else the app default. */
export function singleChatMode(): boolean {
  return effectiveTabStripMode(readZoneStripMode()) === 'never'
}

/** Single-chat mode has no tabs to stack into, so `tab` / `stack` opens become in-place ones.
 *  Bot Mode keeps its own tab routing: its chats live in the Bot workspace's tiles. */
export function singleChatIntent<T extends string>(intent: T, workspaceMode: string): 'in-place' | T {
  if (workspaceMode === 'bots' || (intent !== 'tab' && intent !== 'stack')) {
    return intent
  }

  return singleChatMode() ? 'in-place' : intent
}

/** Session tiles in the main zone that are not in front: hidden tabs with no strip to reach them. */
export function backgroundChatTiles(zone: { active: string; panes: readonly string[] }, prefix: string): string[] {
  return zone.panes.filter(id => id !== zone.active && id.startsWith(prefix)).map(id => id.slice(prefix.length))
}
