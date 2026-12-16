// @vitest-environment jsdom
/**
 * The take-over overlay: it opens watching and connects at once, Take control hands over mouse and
 * keyboard, Escape goes to the computer while in control, and I'm done hands back and closes.
 */

import { act, fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { ComputerOverlay } from './computer-overlay'
import type { Bridge } from './live-canvas'

const target = { computerId: 'pc-1', name: 'hermes-computer' }

function fakeBridge() {
  const connect = vi.fn(() => new Promise<never>(() => {}))

  return { connect, link: { connect, forget: vi.fn(async () => {}) } as unknown as Bridge }
}

describe('computer take-over overlay', () => {
  it('opens watching and connects to the screen straight away', async () => {
    const { connect, link } = fakeBridge()

    render(<ComputerOverlay link={link} onClose={() => {}} target={target} />)
    await act(async () => {})

    expect(screen.getByText('Watching')).toBeTruthy()
    expect(connect).toHaveBeenCalledWith('pc-1')
  })

  it('hands control over, keeps Escape for the computer, and hands back on I am done', async () => {
    const { connect, link } = fakeBridge()
    const onClose = vi.fn()

    render(<ComputerOverlay link={link} onClose={onClose} target={target} />)
    await act(async () => {})
    fireEvent.click(screen.getByRole('button', { name: 'Take control' }))
    await act(async () => {})

    expect(screen.getByText("You're in control")).toBeTruthy()
    expect(connect).toHaveBeenCalledTimes(2)

    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })
    expect(onClose).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: "I'm done" }))
    expect(onClose).toHaveBeenCalledTimes(1)
  })

  it('closes on Escape while only watching', async () => {
    const { link } = fakeBridge()
    const onClose = vi.fn()

    render(<ComputerOverlay link={link} onClose={onClose} target={target} />)
    await act(async () => {})
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' })

    expect(onClose).toHaveBeenCalledTimes(1)
  })
})
