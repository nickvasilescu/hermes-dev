import { act, cleanup, fireEvent, renderHook } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { usePaletteContributions } from '@/app/command-palette/contrib'
import { useKeybinds } from '@/app/hooks/use-keybinds'
import { setRuntimeI18nLocale } from '@/i18n/runtime'
import { isMacPlatform } from '@/lib/platform'
import { resetBinding, setBinding } from '@/store/keybinds'
import { $notifications, clearNotifications } from '@/store/notifications'
import { $shellChoice } from '@/store/shell-variant'
import { $turnVisibility, setTurnVisibility } from '@/store/turn-visibility'
import { ThemeProvider } from '@/themes/context'

import { installTurnVisibilityCommands } from './turn-visibility-commands'

beforeEach(() => installTurnVisibilityCommands())

afterEach(() => {
  cleanup()
  clearNotifications()
  resetBinding('session.new')
  $shellChoice.set(null)
  setRuntimeI18nLocale('en')
  setTurnVisibility('all')
})

it('keeps the shortcut on its default when another key is rebound after enabling the redesign', () => {
  $shellChoice.set(false)
  $shellChoice.set(true)
  setRuntimeI18nLocale('de')
  const { result } = renderHook(usePaletteContributions)
  const row = result.current.find(item => item.label === 'Anzeige der Werkzeugaufrufe wechseln')
  expect(row?.detail?.()).toBe('Alle anzeigen')
  expect(row?.action).toBeDefined()

  act(() => setBinding('session.new', ['mod+shift+n']))
  const overrides = JSON.parse(localStorage.getItem('hermes.desktop.keybinds') ?? '{}')
  expect(overrides['session.new']).toEqual(['mod+shift+n'])
  expect(overrides[row!.action!]).toBeUndefined()
})

it('cycles from the palette and the modified Z chord, leaving classic and plain Undo alone', () => {
  $shellChoice.set(true)
  const deps = {
    archiveSelectedSession: vi.fn(),
    openNewSessionTab: vi.fn(),
    requestGateway: vi.fn(),
    startFreshSession: vi.fn(),
    toggleCommandCenter: vi.fn(),
    toggleSelectedPin: vi.fn()
  }
  const { result } = renderHook(
    () => {
      useKeybinds(deps)

      return usePaletteContributions().find(row => row.label === 'Cycle tool call visibility')
    },
    {
      wrapper: ({ children }) => (
        <MemoryRouter>
          <ThemeProvider>{children}</ThemeProvider>
        </MemoryRouter>
      )
    }
  )
  const pressZ = (altKey: boolean) =>
    fireEvent.keyDown(window.document.body, {
      altKey,
      code: 'KeyZ',
      ctrlKey: !isMacPlatform(),
      key: altKey ? 'Ω' : 'z',
      metaKey: isMacPlatform()
    })

  expect(result.current?.detail?.()).toBe('Show all')
  act(() => result.current!.run())
  expect($turnVisibility.get()).toBe('hide-successful')
  expect(result.current?.detail?.()).toBe('Hide successful')
  expect(pressZ(false)).toBe(true)
  expect(pressZ(true)).toBe(false)
  expect($turnVisibility.get()).toBe('hide-all')
  expect($notifications.get()[0]?.message).toContain('Hide all')

  act(() => $shellChoice.set(false))
  expect(result.current).toBeUndefined()
  expect(pressZ(true)).toBe(true)
  expect($turnVisibility.get()).toBe('hide-all')
})
