// @vitest-environment jsdom
import { createConnection } from 'node:net'

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'

import { $lastRoster } from '@/plugins/hermes-bots/data'
import type * as Gateway from '@/store/gateway'

import { $t3Owner, T3Section } from './t3-inbox'

// A test-only private socket carries canonical calls to a ticketed gateway. No T3 credential in JS.
vi.mock('@/store/gateway', async original => ({
  ...(await original<typeof Gateway>()),
  requestGatewayForAgent: (connection: string, profile: string, method: string, params: unknown) =>
    new Promise((resolve, reject) => {
      const socket = createConnection(process.env.T3_TEST_SOCKET!, () => {
        socket.write(JSON.stringify({ connection, profile, method, params }) + '\n')
      })
      let response = ''
      socket.setEncoding('utf8')
      socket.on('error', reject)
      socket.on('data', chunk => {
        response += String(chunk)
      })
      socket.on('end', () => {
        const reply = JSON.parse(response || '{}')
        if (!reply.result) {
          reject(new Error(reply.error?.message ?? 'missing response'))
        } else {
          resolve(reply.result)
        }
      })
    })
}))

afterEach(() => {
  cleanup()
  $lastRoster.set([])
  $t3Owner.set(null)
})

const timeout = 18_000
async function click(text: string | RegExp) {
  const button = await screen.findByText(text, {}, { timeout })
  await waitFor(() => expect(button.closest('button')?.disabled).toBe(false), { timeout })
  fireEvent.click(button)
}

async function compose(task: string, action: string) {
  const box = await screen.findByPlaceholderText('Instructions', {}, { timeout })
  fireEvent.change(box, { target: { value: task } })
  await click(action)
}

it.skipIf(!process.env.T3_TEST_SOCKET)(
  'launches, answers, interrupts, resumes and denies on two isolated T3 worktrees',
  async () => {
    const id = process.env.T3_TEST_PARENT!
    $t3Owner.set({ connectionId: 'local', id })
    $lastRoster.set([{ name: 'default', connectionId: 'local', canonical_session: { id } }])
    render(<T3Section empty={null} />)
    await screen.findByText('Renderer task', {}, { timeout })
    await click(/New task/)
    fireEvent.change(await screen.findByPlaceholderText('Title', {}, { timeout }), { target: { value: 'Question' } })
    for (const select of screen.getAllByRole('combobox')) {
      const choice = (select as HTMLSelectElement).options[1]
      fireEvent.change(select, { target: { value: choice.value } })
    }
    await compose('ASK_INPUT', 'Start')
    const question = await screen.findByRole('combobox', { name: /Pick report style/ }, { timeout })
    expect(screen.queryByText('Approve once')).toBeNull()
    fireEvent.change(question, { target: { value: 'Compact' } })
    await click('Answer')
    await screen.findByText('Chose compact', {}, { timeout })
    await compose('WAIT_HERE', 'Queue')
    await screen.findByText('Steer', {}, { timeout })
    await compose('FINISH_NOW', 'Steer')
    await screen.findByText('Steered', {}, { timeout })
    await compose('WAIT_HERE', 'Queue')
    await click('Stop')
    await compose('Resume review', 'Resume')
    await screen.findByText('Fixture response', {}, { timeout })
    await click('Snooze 1h')
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull(), { timeout })
    await click('Renderer task')
    await screen.findByText('ASK_TOOL', {}, { timeout })
    await click('Deny')
    expect(await screen.findByText('Denied', {}, { timeout })).toBeTruthy()
  },
  80_000
)
