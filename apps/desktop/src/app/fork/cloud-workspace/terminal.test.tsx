import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { atom } from 'nanostores'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { TerminalSurface } from '@/app/contrib/surfaces'
import { TerminalHostSurface } from '@/app/contrib/terminal-host'
import { $terminalInjection, setTerminalTakeover } from '@/app/right-sidebar/store'
import { readActiveTerminal, registerTerminalReader } from '@/app/right-sidebar/terminal/buffer'
import { runInTerminal } from '@/app/right-sidebar/terminal/run-in-terminal'
import { $terminals, closeActiveTerminal, createTerminal } from '@/app/right-sidebar/terminal/terminals'
import { HeaderShipControl } from '@/app/ship/ship-control'
import { PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { RootTooltipProvider } from '@/components/ui/tooltip'
import { $connectionsRegistry } from '@/store/connection-registry-state'

const { request, terminal } = vi.hoisted(() => ({
  request: vi.fn(),
  terminal: {
    dispose: vi.fn(),
    fit: vi.fn(),
    input: (_text: string) => {},
    resize: (_size: { cols: number; rows: number }) => {},
    write: vi.fn()
  }
}))
const focused = atom<null | string | undefined>('one')
vi.mock('@/store/cloud-workspace', async () => {
  const { useStore } = await import('@nanostores/react')

  return {
    cloudRequest: request,
    useCloudSession() {
      const sessionId = useStore(focused)

      return sessionId ? { backend: 'test', sessionId } : sessionId
    }
  }
})
vi.mock('@/app/right-sidebar/terminal/rail', () => ({ TerminalRail: () => <div>Local terminal</div> }))
vi.mock('@/app/right-sidebar/terminal/instance', () => ({
  TerminalInstance: ({ active }: { active: boolean }) => <div data-active={active}>Local host</div>
}))
vi.mock('@/app/chat', () => ({ ChatView: () => null }))
vi.mock('@/app/chat/sidebar', () => ({ ChatSidebar: () => null }))
vi.mock('@/app/chat/sidebar/portal/portal-sidebar', () => ({ PortalSidebar: () => null }))
vi.mock('@/app/page-views', () => ({}))
vi.mock('@/app/right-sidebar', () => ({ RightSidebarPane: () => null }))
vi.mock('@/app/right-sidebar/review', () => ({ ReviewPane: () => null }))
vi.mock('@/app/shell/hooks/use-statusbar-items', () => ({}))
vi.mock('@/app/shell/model-menu-panel', () => ({}))
vi.mock('@/app/shell/reasoning-menu-panel', () => ({}))
vi.mock('@xterm/xterm', () => ({
  Terminal: class {
    cols = 80
    rows = 24
    options = {}
    write = terminal.write
    dispose = terminal.dispose
    loadAddon() {}
    focus() {}
    blur() {}
    open() {}
    onData(fn: typeof terminal.input) {
      terminal.input = fn
    }
    onResize(fn: typeof terminal.resize) {
      terminal.resize = fn
    }
  }
}))
vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    fit = terminal.fit
  }
}))

const surfaces = (visible = true) => (
  <PaneVisibleContext.Provider value={visible}>
    <TerminalSurface />
    <TerminalHostSurface onAddSelectionToChat={vi.fn()} />
  </PaneVisibleContext.Provider>
)

beforeEach(() => {
  setTerminalTakeover(true)
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      constructor(private callback: (entries: unknown[]) => void) {}
      observe() {
        this.callback([{ isIntersecting: true, intersectionRect: { width: 600, height: 300 } }])
      }
      disconnect() {}
    }
  )
})

afterEach(() => {
  cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  focused.set('one')
  setTerminalTakeover(false)
  request.mockReset()
  vi.clearAllMocks()
})

it('never starts a host shell in Cloud and parks an existing Local job through resume and back', async () => {
  vi.stubGlobal('hermesDesktop', { terminal: {} })
  const registry = $connectionsRegistry.get()
  $connectionsRegistry.set({
    connections: [{ id: 'local', kind: 'local', label: 'This device', tokenPreview: null, tokenSet: false }],
    primary: 'local',
    secureTokenStorage: true,
    version: 2
  })
  const { container } = render(surfaces())
  expect(screen.queryByText('Local host')).toBeNull()
  expect(screen.queryByText('Local terminal')).toBeNull()
  expect(await screen.findByRole('button', { name: 'Open new terminal' })).toBeTruthy()
  const list = $terminals.get()
  createTerminal()
  expect($terminals.get()).toBe(list)
  expect(request).not.toHaveBeenCalled()
  vi.spyOn(container.ownerDocument, 'hasFocus').mockReturnValue(true)
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 600, 300))
  act(() => focused.set(null))
  const workspace = await screen.findByText('Local host')
  const overlay = workspace.closest('[data-persistent-terminal]')
  const running = $terminals.get()
  const stop = registerTerminalReader(running[0].id, () => ({
    cursor_row: 0,
    end: 1,
    start: 0,
    text: 'host',
    total_lines: 1,
    viewport_rows: 1
  }))
  expect(readActiveTerminal()?.text).toBe('host')
  expect(overlay?.getAttribute('aria-hidden')).toBe('false')
  for (const next of [undefined, 'one']) {
    act(() => focused.set(next))
    expect(screen.queryByText('Local terminal')).toBeNull()
    expect(workspace.isConnected).toBe(true)
    expect(workspace.getAttribute('data-active')).toBe('false')
    expect(overlay?.hasAttribute('inert')).toBe(true)
    expect(readActiveTerminal()).toBeNull()
    act(() => {
      createTerminal()
      expect(runInTerminal('pwd', 'local')).toBe(false)
      closeActiveTerminal()
      setTerminalTakeover(true)
    })
    expect($terminals.get()).toBe(running)
    expect($terminalInjection.get()).toBeNull()
  }
  act(() => focused.set(null))
  expect(screen.getByText('Local host')).toBe(workspace)
  expect(overlay?.getAttribute('aria-hidden')).toBe('false')
  expect(screen.getByText('Local terminal')).toBeTruthy()
  expect(readActiveTerminal()?.text).toBe('host')
  stop()
  act(() => $terminals.set(list))
  $connectionsRegistry.set(registry)
})

it('serializes xterm input with the output cursor, sleeps when hidden and cannot send across chats', async () => {
  const firstRead = Promise.withResolvers<{ cursor: number; text: string }>()
  const late = Promise.withResolvers<{ cursor: number; text: string }>()
  request
    .mockResolvedValueOnce({ terminal_id: 'pty', cursor: 0 })
    .mockReturnValueOnce(firstRead.promise)
    .mockResolvedValueOnce({ cursor: 7, text: 'echo' })
    .mockResolvedValueOnce({ cursor: 7 })
    .mockReturnValueOnce(late.promise)
    .mockResolvedValue({})
  const view = render(surfaces())
  const start = await screen.findByRole('button', { name: 'Open new terminal' })
  vi.useFakeTimers()
  await act(async () => {
    fireEvent.click(start)
  })
  expect(request.mock.calls).toEqual([
    ['one', { action: 'terminal_open', cols: 80, rows: 24 }],
    ['one', { action: 'terminal_io', cursor: 0, terminal_id: 'pty' }]
  ])
  terminal.input('ls')
  terminal.input('\r')
  terminal.resize({ cols: 90, rows: 30 })
  expect(request).toHaveBeenCalledTimes(2)
  await act(async () => {
    firstRead.resolve({ cursor: 4, text: '$ ' })
    await vi.advanceTimersByTimeAsync(40)
  })
  expect(terminal.write).toHaveBeenCalledWith('$ ')
  expect(request).toHaveBeenLastCalledWith('one', {
    action: 'terminal_io',
    terminal_id: 'pty',
    cursor: 4,
    text: 'ls\r',
    cols: 90,
    rows: 30
  })
  view.rerender(surfaces(false))
  terminal.input('hidden')
  await vi.advanceTimersByTimeAsync(3000)
  expect(request).toHaveBeenCalledTimes(3)
  view.rerender(surfaces())
  await vi.advanceTimersByTimeAsync(20)
  expect(request).toHaveBeenLastCalledWith('one', { action: 'terminal_io', terminal_id: 'pty', cursor: 7 })
  const doc = view.container.ownerDocument
  const state = vi.spyOn(doc, 'visibilityState', 'get').mockReturnValue('hidden')
  act(() => {
    doc.dispatchEvent(new Event('visibilitychange'))
  })
  await vi.advanceTimersByTimeAsync(3000)
  expect(request).toHaveBeenCalledTimes(4)
  state.mockReturnValue('visible')
  act(() => {
    doc.dispatchEvent(new Event('visibilitychange'))
  })
  await vi.advanceTimersByTimeAsync(20)
  expect(request).toHaveBeenCalledTimes(5)
  terminal.input('queued')
  act(() => focused.set('two'))
  terminal.input('stale')
  await act(async () => late.resolve({ cursor: 9, text: 'late' }))
  await vi.advanceTimersByTimeAsync(3000)
  expect(terminal.write).not.toHaveBeenCalledWith('late')
  expect(request).toHaveBeenCalledTimes(6)
  expect(request).toHaveBeenLastCalledWith('one', { action: 'terminal_close', terminal_id: 'pty' })
  expect(terminal.dispose).toHaveBeenCalledTimes(1)
})

it('streams a large paste across UTF-8 boundaries without closing the PTY or losing subsequent input', async () => {
  request.mockResolvedValueOnce({ terminal_id: 'pty' }).mockResolvedValue({ cursor: 0 })
  render(surfaces())
  const start = await screen.findByRole('button', { name: 'Open new terminal' })
  vi.useFakeTimers()
  await act(async () => {
    fireEvent.click(start)
  })
  const paste = 'x'.repeat(8191) + '🌲日'.repeat(1800)
  terminal.input(paste)
  terminal.input('\r')
  await act(async () => {
    await vi.advanceTimersByTimeAsync(100)
  })
  const chunks = request.mock.calls.flatMap(([, params]) => (params.text ? [params.text as string] : []))
  expect(chunks.join('')).toBe(paste + '\r')
  for (const chunk of chunks) {
    const bytes = new TextEncoder().encode(chunk)
    expect(new TextDecoder().decode(bytes)).toBe(chunk)
    expect(bytes.byteLength).toBeLessThanOrEqual(8192)
  }
  expect(request.mock.calls.some(([, params]) => params.action === 'terminal_close')).toBe(false)
})

it('preserves the input order only on an explicit refusal before the worker queued the text', async () => {
  request
    .mockResolvedValueOnce({ terminal_id: 'pty' })
    .mockResolvedValueOnce({ cursor: 0 })
    .mockResolvedValueOnce({ status: 'busy' })
    .mockResolvedValue({ cursor: 0 })
  render(surfaces())
  const start = await screen.findByRole('button', { name: 'Open new terminal' })
  vi.useFakeTimers()
  await act(async () => {
    fireEvent.click(start)
  })
  terminal.input('abc')
  await act(async () => {
    await vi.advanceTimersByTimeAsync(20)
    terminal.input('d')
    await vi.advanceTimersByTimeAsync(300)
  })
  expect(request.mock.calls.flatMap(([, params]) => params.text ?? [])).toEqual(['abc', 'abcd'])
})

it('closes a late terminal_open response on the original session without reading it', async () => {
  const opening = Promise.withResolvers<{ terminal_id: string }>()
  request.mockReturnValueOnce(opening.promise).mockResolvedValue({})
  render(surfaces())
  fireEvent.click(await screen.findByRole('button', { name: 'Open new terminal' }))
  act(() => focused.set('two'))
  await act(async () => opening.resolve({ terminal_id: 'late' }))
  expect(request.mock.calls).toEqual([
    ['one', { action: 'terminal_open', cols: 80, rows: 24 }],
    ['one', { action: 'terminal_close', terminal_id: 'late' }]
  ])
})

it('stops the connected terminal before pausing and does not poll or wake it again', async () => {
  request.mockImplementation(
    async (_id: string, { action }: { action: string }) =>
      ({
        terminal_open: { terminal_id: 'pty' },
        terminal_io: { cursor: 0 },
        terminal_close: {},
        status: { status: 'running' },
        pause: { status: 'paused' }
      })[action]
  )
  render(
    <RootTooltipProvider>
      <HeaderShipControl />
      {surfaces()}
    </RootTooltipProvider>
  )
  const start = await screen.findByRole('button', { name: 'Open new terminal' })
  await act(async () => {
    fireEvent.click(start)
  })
  fireEvent.click(screen.getByRole('button', { name: 'Cloud workspace' }))
  await screen.findByText('running')
  fireEvent.click(screen.getByRole('button', { name: 'Pause' }))
  await screen.findByText('paused')
  expect(request.mock.calls.slice(-2)).toEqual([
    ['one', { action: 'terminal_close', terminal_id: 'pty' }],
    ['one', { action: 'pause' }]
  ])
  const calls = request.mock.calls.length
  await new Promise(resolve => setTimeout(resolve, 500))
  expect(request).toHaveBeenCalledTimes(calls)
})
