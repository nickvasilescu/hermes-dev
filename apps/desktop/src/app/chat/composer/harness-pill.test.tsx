import { AssistantRuntimeProvider, type ThreadMessageLike, useExternalStoreRuntime } from '@assistant-ui/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import {
  actRender,
  Harness,
  type HarnessHandle,
  RUNTIME_SESSION_ID
} from '@/app/session/hooks/use-prompt-actions/index-test-utils'
import type { HermesGateway } from '@/hermes'
import { I18nProvider } from '@/i18n'
import { queryClient } from '@/lib/query-client'
import { $shellChoice } from '@/store/shell-variant'

import type { ChatBarProps, ChatBarState } from './types'

import { ChatBar } from '.'

const state: ChatBarState = {
  model: { canSwitch: true, model: 'gpt-5.4', provider: 'openai-codex' },
  tools: { enabled: true, label: '' },
  voice: { enabled: false, active: false }
}

const catalog = { commands: { '/pi': { slash_exec: true }, '/hermes': { slash_exec: true } } }

function Composer(props: Pick<ChatBarProps, 'gateway' | 'onSubmit' | 'sessionId' | 'busy'>) {
  const runtime = useExternalStoreRuntime({
    convertMessage: (message: ThreadMessageLike) => message,
    isRunning: false,
    messages: [] as ThreadMessageLike[],
    onNew: async () => {}
  })

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <I18nProvider configClient={null} initialLocale="en">
          <ChatBar {...props} disabled={false} onCancel={vi.fn()} state={state} />
        </I18nProvider>
      </MemoryRouter>
    </AssistantRuntimeProvider>
  )
}

beforeEach(() => $shellChoice.set(true))

afterEach(() => {
  cleanup()
  queryClient.clear()
  $shellChoice.set(null)
})

it('shares gateway-confirmed switches with typed commands and keeps the old pick on refusal', async () => {
  const exec = vi
    .fn()
    .mockResolvedValueOnce({ type: 'exec', output: 'Harness: Hermes' })
    .mockResolvedValueOnce({ type: 'exec', output: 'Pi requires a Codex model' })
    .mockResolvedValueOnce({ type: 'exec', output: 'Harness: Pi (fast)\nRecent text only.' })
    .mockResolvedValueOnce({ type: 'exec', output: 'Harness: Hermes' })
  const request = vi.fn(async (method: string, params?: Record<string, unknown>) => {
    if (method === 'slash.exec') {
      return exec(params)
    }
    return method === 'commands.catalog' ? catalog : {}
  })
  const gateway = { request } as unknown as HermesGateway
  let actions!: HarnessHandle
  await actRender(
    <Harness onReady={h => (actions = h)} refreshSessions={async () => undefined} requestGateway={request} />
  )
  const props = { gateway, sessionId: RUNTIME_SESSION_ID, onSubmit: actions.submitTextRaw }
  const view = render(<Composer {...props} busy={false} />)
  const button = await screen.findByRole('button', { name: 'Harness: Hermes' })
  expect(button.closest('[data-slot="portal-composer-model-slot"]')).toBeTruthy()
  fireEvent.pointerDown(button)
  fireEvent.click(await screen.findByRole('menuitemradio', { name: /Pi \(fast\)/ }))
  await waitFor(() => expect(JSON.stringify(actions.state().messages)).toContain('Pi requires a Codex model'))
  expect(button.textContent).toContain('Hermes')
  await actions.submitText('/pi')
  fireEvent.pointerDown(await screen.findByRole('button', { name: 'Harness: Pi' }))
  fireEvent.click(await screen.findByRole('menuitemradio', { name: 'Hermes' }))
  await screen.findByRole('button', { name: 'Harness: Hermes' })
  expect(exec.mock.calls.map(([params]) => params)).toEqual(
    ['pi status', 'pi', 'pi', 'hermes'].map(command => ({ command, session_id: RUNTIME_SESSION_ID }))
  )
  view.rerender(<Composer {...props} busy />)
  expect(screen.getByRole('button', { name: 'Harness: Hermes' }).hasAttribute('disabled')).toBe(true)
})

it('rechecks each chat, ignores late status and never probes an older gateway’s /pi quick command', async () => {
  const first = Promise.withResolvers<{ output: string }>()
  const status = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue({ output: 'Harness: Hermes' })
  const gateway = {
    request: async (method: string, params: Record<string, unknown>) => {
      if (method === 'commands.catalog') {
        return params.session_id === 'old' ? { canon: { '/pi': '/pi' } } : catalog
      }
      return method === 'slash.exec' ? status(params.session_id) : {}
    }
  } as unknown as HermesGateway
  const chat = (sessionId: string) => (
    <Composer busy={false} gateway={gateway} onSubmit={vi.fn()} sessionId={sessionId} />
  )
  const view = render(chat('a'))
  await waitFor(() => expect(status).toHaveBeenCalledWith('a'))
  view.rerender(chat('b'))
  await screen.findByRole('button', { name: 'Harness: Hermes' })
  await act(async () => first.resolve({ output: 'Harness: Pi' }))
  expect(screen.queryByRole('button', { name: 'Harness: Pi' })).toBeNull()
  view.rerender(chat('a'))
  await screen.findByRole('button', { name: 'Harness: Hermes' })
  await act(async () => view.rerender(chat('old')))
  expect(screen.queryByRole('button', { name: /Harness:/ })).toBeNull()
  expect(status.mock.calls).toEqual([['a'], ['b'], ['a']])
})
