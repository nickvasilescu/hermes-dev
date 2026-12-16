// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { PaneVisibleContext } from '@/components/pane-shell/pane-visibility'
import { isSharedPreferenceKey } from '@/lib/ui-preferences/keys'

import { closeFindBar, openFindBar } from './find-in-page'
import { $turnVisibility, cycleTurnVisibility, setTurnVisibility, useRevealTurnActivity } from './turn-visibility'

const KEY = 'hermes.desktop.turnVisibility.v1'

afterEach(() => {
  cleanup()
  closeFindBar()
  setTurnVisibility('all')
  localStorage.removeItem(KEY)
  vi.resetModules()
})

it('cycles all four display modes in order and restores the choice only on this device', async () => {
  expect($turnVisibility.get()).toBe('all')
  for (const mode of ['hide-successful', 'hide-all', 'zen', 'all']) {
    cycleTurnVisibility()
    expect($turnVisibility.get()).toBe(mode)
  }

  setTurnVisibility('zen')
  expect(isSharedPreferenceKey(KEY)).toBe(false)
  expect(localStorage.getItem(KEY)).toBe('zen')
  vi.resetModules()
  expect((await import('./turn-visibility')).$turnVisibility.get()).toBe('zen')
})

it('reveals activity for Find only while open in a visible chat without changing the preference', () => {
  setTurnVisibility('zen')
  const active = renderHook(() => useRevealTurnActivity())
  const background = renderHook(() => useRevealTurnActivity(), {
    wrapper: ({ children }) => <PaneVisibleContext value={false}>{children}</PaneVisibleContext>
  })

  expect(active.result.current).toBe(false)
  act(openFindBar)
  expect(active.result.current).toBe(true)
  expect(background.result.current).toBe(false)
  expect($turnVisibility.get()).toBe('zen')
  expect(localStorage.getItem(KEY)).toBe('zen')
  act(closeFindBar)
  expect(active.result.current).toBe(false)
  expect($turnVisibility.get()).toBe('zen')
})
