import { Button, Codicon, openExternalLink, useValue } from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'

import { ComputerPane } from './computer-pane'
import { orgoBridge } from './live-canvas'
import { OrgoScreen } from './orgo-screen'
import { $computerTarget, type ComputerTarget, orgoUrl } from './target'

type Machine = ComputerTarget & { os: string; status: string; workspace: string }
const systems: Record<string, string> = {
  macos: 'macOS',
  linux: 'Linux',
  windows: 'Windows',
  ios: 'iOS',
  android: 'Android'
}

function useInventory() {
  const [machines, setMachines] = useState<Machine[]>([])
  const [revision, refresh] = useState(0)
  const [state, setState] = useState<'loading' | 'ready' | 'failed'>('loading')
  useEffect(() => {
    let current = true
    const list = orgoBridge()?.list
    if (!list) {
      setState('failed')
      return
    }
    setState('loading')
    void list()
      .then(items => {
        if (current) {
          setMachines(items)
          setState('ready')
        }
      })
      .catch(() => {
        if (current) {
          setState('failed')
        }
      })
    return () => {
      current = false
    }
  }, [revision])
  return { machines, state, revision, reload: () => refresh(n => n + 1) }
}

function Thumbnail({ machine }: { machine: Machine }) {
  const [image, setImage] = useState<string | null>(null)
  const tile = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    const node = tile.current
    const snapshot = orgoBridge()?.snapshot
    if (!snapshot || !node || machine.status !== 'running') {
      return
    }
    let current = true
    let requested = false
    function load() {
      if (!snapshot || requested || !current) {
        return
      }
      requested = true
      void snapshot(machine.computerId)
        .then(value => {
          if (current) {
            setImage(value)
          }
        })
        .catch(() => {})
    }
    const observer =
      typeof IntersectionObserver === 'undefined'
        ? null
        : new IntersectionObserver(entries => {
            if (entries.some(e => e.isIntersecting)) {
              load()
            }
          })
    if (observer) {
      observer.observe(node)
    } else {
      load()
    }
    return () => {
      current = false
      observer?.disconnect()
    }
  }, [machine.computerId, machine.status])
  return (
    <span
      className="relative flex aspect-video w-full items-center justify-center overflow-hidden bg-(--ui-bg-secondary) text-(--ui-text-secondary)"
      ref={tile}
    >
      {image ? (
        <img
          alt=""
          className="absolute inset-0 size-full object-contain"
          draggable={false}
          onError={() => setImage(null)}
          src={image}
        />
      ) : (
        <Codicon name="device-desktop" size="2rem" />
      )}
      <span className="absolute bottom-2 left-2 rounded bg-(--ui-bg-chrome) px-2 py-0.5 text-xs">
        {systems[machine.os] ?? machine.os}
      </span>
    </span>
  )
}

export function ComputerGrid() {
  const root = useRef<HTMLDivElement>(null)
  const saved = useValue($computerTarget)
  const { machines, state, revision, reload } = useInventory()
  const [selected, select] = useState<Machine | null>(null)
  const [vnc, setVnc] = useState(false)
  const items =
    state === 'failed' && !machines.length ? [{ ...saved, os: '', workspace: 'Saved computer', status: '' }] : machines
  function open(machine: Machine) {
    if (!orgoBridge()) {
      openExternalLink(orgoUrl(machine))
      return
    }
    setVnc(Boolean(machine.os && machine.os !== 'linux'))
    select(machine)
    // Remain in the full workspace viewer when the host declines native fullscreen.
    void root.current?.requestFullscreen?.().catch(() => {})
  }
  function back() {
    const frame = root.current
    if (frame && frame.ownerDocument.fullscreenElement === frame) {
      void frame.ownerDocument.exitFullscreen().catch(() => {})
    }
    select(null)
    reload()
  }
  return (
    <div className="h-full min-h-0 w-full bg-(--ui-bg-chrome)" data-slot="computer-grid" ref={root}>
      {selected ? (
        vnc ? (
          <OrgoScreen key={selected.computerId} machine={selected} onBack={back} />
        ) : (
          <ComputerPane key={selected.computerId} onBack={back} onVnc={() => setVnc(true)} selected={selected} />
        )
      ) : (
        <section className="h-full overflow-y-auto p-6">
          <header className="mb-5 flex items-center justify-between gap-3">
            <h1 className="text-lg font-semibold text-(--ui-text-primary)">Computers</h1>
            <Button disabled={state === 'loading'} onClick={reload} size="sm" variant="ghost">
              <Codicon name="refresh" /> Refresh
            </Button>
          </header>
          {state === 'loading' && (
            <p className="mb-3 text-sm text-(--ui-text-secondary)" role="status">
              Loading computers…
            </p>
          )}
          {state === 'failed' && (
            <p className="mb-3 text-sm text-(--ui-text-secondary)" role="alert">
              Couldn’t refresh computers. Check your Orgo sign-in and try again.
            </p>
          )}
          {state === 'ready' && !items.length && (
            <p className="text-sm text-(--ui-text-secondary)">No computers found in your Orgo workspaces.</p>
          )}
          <div className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,16rem),1fr))] gap-4">
            {items.map(machine => (
              <button
                className="group flex min-w-0 flex-col overflow-hidden rounded-xl border border-(--ui-stroke-tertiary) text-left hover:border-(--ui-stroke-primary) focus-visible:outline-auto"
                key={machine.computerId}
                onClick={() => open(machine)}
                type="button"
              >
                <Thumbnail key={revision} machine={machine} />
                <span className="flex w-full items-center justify-between gap-2 p-3">
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium text-(--ui-text-primary)">{machine.name}</span>
                    <span className="block truncate text-xs text-(--ui-text-tertiary)">{machine.workspace}</span>
                  </span>
                  <span className="flex items-center gap-2 text-xs text-(--ui-text-secondary) capitalize">
                    {machine.status}
                    <Codicon name="screen-full" />
                  </span>
                </span>
              </button>
            ))}
          </div>
        </section>
      )}
    </div>
  )
}
