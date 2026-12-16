// Fork-only (FORK.md): the upstream-sync row in the redesigned rail's foot, next to upstream's
// own update row and styled like it. The redesign keeps its status bar collapsed by default, so
// this is where the item is actually seen. It also mounts the dev-only controller that fills
// `$upstreamSync`, and renders nothing until it does.
import { useStore } from '@nanostores/react'

import { Codicon } from '@/components/ui/codicon'
import { Tip } from '@/components/ui/tooltip'

import { $upstreamSync } from './upstream-sync-store'
import type { UpstreamSyncKind } from './upstream-sync-view'
import { useUpstreamSync } from './use-upstream-sync'

const GLYPHS: Record<Exclude<UpstreamSyncKind, 'hidden'>, string> = {
  behind: 'repo-forked',
  blocked: 'warning',
  ready: 'git-merge',
  restart: 'debug-restart',
  running: 'sync'
}

export function ForkUpstreamRow() {
  useUpstreamSync()
  const item = useStore($upstreamSync)

  if (!item || item.view.kind === 'hidden') {
    return null
  }

  const { kind, label = '', title } = item.view
  // Quiet while merely behind (upstream always is, within hours); a dot once it needs Nick.
  const alert = kind === 'ready' || kind === 'blocked' || kind === 'restart'

  return (
    <Tip label={title ?? label} placement="left-rail">
      <button
        aria-label={label}
        className="portal-nav-row"
        data-kind={kind}
        data-slot="global-nav-fork-upstream"
        onClick={item.onSelect}
        type="button"
      >
        <span aria-hidden className="portal-nav-row-icon">
          <Codicon name={GLYPHS[kind]} spinning={kind === 'running'} />
          {alert && <span aria-hidden data-slot="rail-alert" data-tone="news" />}
        </span>
        <span className="portal-nav-row-label">{label}</span>
      </button>
    </Tip>
  )
}
