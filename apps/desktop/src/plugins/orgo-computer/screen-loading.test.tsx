// @vitest-environment jsdom

import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { ComputerOverviewSection } from './computer-overview'
import { ComputerPane } from './computer-pane'
import type { ScreenStatus } from './relay-screen'
import { $computerTarget, DEFAULT_COMPUTER } from './target'

const original = window.hermesDesktop
const connect = vi.fn(async () => ({ expiresAt: 0, grant: 'g', streamUrl: 'https://stream.example' }))
let report: (status: ScreenStatus) => void

vi.mock('./computer-audio', () => ({ startComputerAudio: vi.fn() }))
vi.mock('./relay-screen', () => ({
  RelayScreen: class {
    constructor(_canvas: unknown, _conn: unknown, onStatus: typeof report) {
      report = onStatus
    }

    dispose() {}
  }
}))

beforeEach(() => {
  window.hermesDesktop = {
    ...original,
    orgoStream: { connect, forget: vi.fn(), setInput: vi.fn(), readClipboard: vi.fn(), writeClipboard: vi.fn() }
  } as typeof original
})

afterEach(() => {
  window.hermesDesktop = original
  act(() => $computerTarget.set(DEFAULT_COMPUTER))
})

const loader = () => screen.queryByRole('progressbar', { name: 'Connecting' })
const live: ScreenStatus = { control: false, fps: 1, height: 1200, kind: 'live', transport: 'direct', width: 1920 }

describe('waiting for a computer picture', () => {
  it('shows the loader in both the thumbnail and the expanded viewer, even when opened before a frame', async () => {
    render(<ComputerOverviewSection connectionId={null} profile="default" />)
    expect(loader()).toBeTruthy()
    fireEvent.click(screen.getByRole('button', { name: /^Show / }))
    await act(async () => {})
    expect(screen.getByRole('dialog').contains(loader())).toBe(true)

    act(() => report(live))
    expect(loader()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Take control' }))
    await act(async () => {})
    expect(loader()).toBeNull()
  })

  it('shows the loader again for a different computer, then makes way for retry on failure', async () => {
    render(<ComputerPane />)
    await act(async () => {})
    act(() => report(live))
    connect.mockClear()
    await act(async () => $computerTarget.set({ computerId: 'second', name: 'Another computer' }))
    expect(loader()).toBeTruthy()
    expect(connect).toHaveBeenCalledTimes(1)

    act(() => report({ detail: 'offline', kind: 'lost' }))
    expect(loader()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    expect(loader()).toBeTruthy()
  })

  it('covers the empty page until the first picture, but keeps that picture on reconnect', async () => {
    render(<ComputerPane />)
    expect(loader()).toBeTruthy()
    await act(async () => {})
    expect(loader()).toBeTruthy()

    act(() => report(live))
    expect(loader()).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect' }))
    await act(async () => {})
    expect(loader()).toBeNull()
  })
})
