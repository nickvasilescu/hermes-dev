// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { ComputerOverviewSection } from './computer-overview'
import { ComputerPane } from './computer-pane'

vi.mock('./computer-audio', () => ({ startComputerAudio: vi.fn() }))

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('streams Computer and Overview without showing or polling personas even with a legacy bridge', () => {
  const connect = vi.fn(() => new Promise<never>(() => {}))
  const request = vi.fn().mockResolvedValue({ ok: false })
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.stubGlobal('hermesDesktop', {
    ...window.hermesDesktop,
    orgoStream: { connect, forget: vi.fn(), setInput: vi.fn(), readClipboard: vi.fn(), writeClipboard: vi.fn() },
    orgoPersonas: { request }
  })
  render(
    <>
      <ComputerOverviewSection connectionId={null} profile="default" />
      <ComputerPane />
    </>
  )
  expect(connect).toHaveBeenCalledTimes(2)
  expect(request).not.toHaveBeenCalled()
  expect(screen.queryAllByRole('group', { name: /personas/i })).toHaveLength(0)
  expect(screen.queryByRole('button', { name: 'Personas' })).toBeNull()
})
