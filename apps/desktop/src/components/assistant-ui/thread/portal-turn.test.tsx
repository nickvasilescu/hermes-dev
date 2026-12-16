// @vitest-environment jsdom
import type { ThreadMessage } from '@assistant-ui/react'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { atom } from 'nanostores'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { ChatBar } from '@/app/chat/composer'
import { PortalAttachMenu } from '@/app/chat/composer/portal/portal-attach-menu'
import { PRIMARY_SESSION_VIEW, SessionViewProvider } from '@/app/chat/session-view'
import { toChatMessages } from '@/lib/chat-messages'
import { concatToolPartsUnique, toRuntimeMessage } from '@/lib/chat-runtime'
import { clearClarifyRequest, setClarifyRequest } from '@/store/clarify'
import { closeFindBar, openFindBar } from '@/store/find-in-page'
import { $gateway } from '@/store/gateway'
import { $reactionsEnabled } from '@/store/reactions-enabled'
import { $reasoningCollapsedByDefault, $showReasoning } from '@/store/reasoning-disclosure'
import { $activeSessionId, $selectedStoredSessionId } from '@/store/session'
import { $botChatScopes } from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'
import { $showToolActivity } from '@/store/tool-activity'
import { $draftingToolSessions, setSessionDraftingTool } from '@/store/tool-drafting'
import { $toolDisclosureStates } from '@/store/tool-view'
import { $turnVisibility, setTurnVisibility } from '@/store/turn-visibility'

import {
  assistantMessage,
  stubThreadEnvironment,
  stubThreadViewportSize,
  ThreadRuntime,
  userMessage
} from '../test-utils'

import { Thread } from '.'

stubThreadEnvironment()
stubThreadViewportSize()

beforeEach(() => {
  $toolDisclosureStates.set({})
  $shellChoice.set(true)
  $showToolActivity.set(true)
  $showReasoning.set(true)
  $reasoningCollapsedByDefault.set(true)
})

afterEach(() => {
  cleanup()
  $reactionsEnabled.set(false)
  $activeSessionId.set(null)
  $selectedStoredSessionId.set(null)
  $botChatScopes.set({})
  $draftingToolSessions.set({})
  closeFindBar()
  $toolDisclosureStates.set({})
  $shellChoice.set(null)
  setTurnVisibility('all')
})

const text = (value: string) => ({ type: 'text', text: value })
const thought = (value: string) => ({ type: 'reasoning', text: value })

function turn(content: unknown[], running = true, custom = {}, id = 'answer') {
  const reply = assistantMessage()

  return {
    ...reply,
    id,
    content,
    status: running ? { type: 'running' } : reply.status,
    metadata: { ...reply.metadata, custom }
  } as ThreadMessage
}

function transcript(...replies: ThreadMessage[]) {
  return (
    <ThreadRuntime messages={[userMessage(), ...replies]}>
      <Thread />
    </ThreadRuntime>
  )
}

it('retains the live slot and clock when the first real message replaces the optimistic placeholder', async () => {
  const { container, rerender } = render(transcript(turn([], true, {}, 'placeholder')))
  const header = container.querySelector('[data-slot="turn-header"]')
  const live = container.querySelector('[data-slot="turn-live-activity"]')
  expect(live?.textContent).toBe('Thinking')
  rerender(transcript(turn([thought('Checking the inputs.')])))
  expect(await screen.findByRole('button', { name: /Checking the inputs/ })).toBeTruthy()
  expect(container.querySelector('[data-slot="turn-header"]')).toBe(header)
  expect(container.querySelector('[data-slot="turn-live-activity"]')).toBe(live)
})

it('fades the first streaming block without sliding the entire message at the same time', async () => {
  const animate = vi.spyOn(Element.prototype, 'animate')
  try {
    const { container } = render(transcript(turn([text('Streaming reply')], true, {}, 'fade-reply')))
    const paragraph = await screen.findByText('Streaming reply')
    expect(animate.mock.contexts).toContain(paragraph)
    expect(animate.mock.contexts).not.toContain(container.querySelector('[data-slot="aui_assistant-message-root"]'))
  } finally {
    animate.mockRestore()
  }
})

it('uses one timer and one activity slot, then yields to streaming text', async () => {
  const { container, rerender } = render(transcript(turn([])))
  const header = container.querySelector('[data-slot="turn-header"]')
  const live = container.querySelector('[data-slot="turn-live-activity"]')

  expect(header?.textContent).toMatch(/Working for \d+s/)
  expect(live?.textContent).toContain('Thinking')
  const reasoning = thought('**Checking the schema**\n\nA detail worth inspecting.')
  rerender(transcript(turn([reasoning])))
  const toggle = await screen.findByRole('button', { name: /Checking the schema/ })
  expect(container.querySelector('[data-slot="turn-live-activity"]')).toBe(live)
  expect(container.querySelectorAll('[data-slot="turn-header"]')).toHaveLength(1)
  expect(container.textContent).not.toContain('worth inspecting')
  fireEvent.click(toggle)
  expect(await screen.findByText(/worth inspecting/)).toBeTruthy()
  fireEvent.click(toggle)
  rerender(transcript(turn([reasoning, text('First tokens')])))
  expect(await screen.findByText('First tokens')).toBeTruthy()
  expect(container.querySelector('[data-slot="turn-live-activity"]')).toBeNull()
  expect(container.querySelector('[data-slot="turn-header"]')).toBe(header)
  expect(container.textContent).not.toContain('Thought for')
})

const call = (id: string, toolName: string, args: Record<string, unknown>, result?: unknown) => ({
  type: 'tool-call',
  toolName,
  toolCallId: id,
  args,
  argsText: JSON.stringify(args),
  result
})
it.each(['hide-all', 'zen'] as const)(
  'keeps one live form at the composer before and after the tool row in %s',
  async mode => {
    setTurnVisibility(mode)
    const sessionId = 'rt-q'
    const request = vi.fn(async (_method: string, _params: unknown) => ({ status: 'ok' }))
    const questions = [
      { qid: 'one', question: 'Restart?', choices: ['Now', 'Later'], multiSelect: false },
      { qid: 'two', question: 'Which machine?', choices: null, multiSelect: false }
    ]
    const ask = { requestId: 'req', sessionId, questions }
    const view = (parts: unknown[], id = sessionId) => (
      <MemoryRouter>
        <ThreadRuntime messages={[userMessage(), turn(parts)]}>
          <Thread />
          <ChatBar
            busy
            disabled={false}
            gateway={null}
            onCancel={vi.fn()}
            onSubmit={vi.fn(async () => true)}
            sessionId={id}
            state={{
              model: { canSwitch: false, model: '', provider: '' },
              tools: { enabled: false, label: '' },
              voice: { enabled: false, active: false }
            }}
          />
        </ThreadRuntime>
      </MemoryRouter>
    )
    const work = [call('other', 'terminal', { command: 'pwd' }, 'hidden log')]
    const live = [...work, call('q', 'clarify', { questions })]
    try {
      $activeSessionId.set(sessionId)
      $gateway.set({ request } as never)
      setClarifyRequest(ask)
      const { container, rerender } = render(view(work))
      const forms = () => container.querySelectorAll('form[data-clarify-batch]')
      expect(forms()).toHaveLength(1)
      expect(forms()[0].closest('[data-slot="composer-dock"]')).toBeTruthy()
      rerender(view(live))
      expect(forms()).toHaveLength(1)
      expect(screen.getByText('Restart?')).toBeTruthy()
      expect(screen.getByText('Which machine?')).toBeTruthy()
      expect(screen.queryByText('hidden log')).toBeNull()
      fireEvent.click(screen.getByRole('button', { name: /Later/ }))
      const other = forms()[0].querySelectorAll('textarea')[1]
      fireEvent.change(other, { target: { value: 'Lab' } })
      fireEvent.keyDown(other, { key: 'Enter', metaKey: true })
      fireEvent.keyDown(other, { key: 'Enter', metaKey: true, repeat: true })
      await act(async () => {
        await Promise.resolve()
      })
      expect(request.mock.calls.filter(([m]) => m === 'clarify.lock').map(([, p]) => p)).toEqual([
        { request_id: 'req', question_id: 'one', answer: 'Later' },
        { request_id: 'req', question_id: 'two', answer: 'Lab' }
      ])
      expect(container.querySelector('[data-slot="composer-dock"] form[data-clarify-batch]')).toBeNull()
      const result = {
        outcome: 'submitted',
        responses: questions.map((q, index) => ({
          question: q.question,
          status: 'answered',
          user_response: index ? 'Lab' : 'Later'
        }))
      }
      rerender(view([...work, call('q', 'clarify', { questions }, result)]))
      expect(await screen.findByText('Lab')).toBeTruthy()
      expect(forms()).toHaveLength(0)
    } finally {
      cleanup()
      clearClarifyRequest('req', sessionId)
      $activeSessionId.set(null)
      $gateway.set(null)
    }
  }
)

const firstRead = call('file-1', 'read_file', { path: 'one.ts' }, { content: 'first' })
const secondRead = call('file-2', 'read_file', { path: 'two.ts' }, { content: 'second' })
const command = (done: boolean) =>
  call('run-1', 'terminal', { command: 'npm test' }, done ? { exit_code: 0 } : undefined)

it('groups adjacent work across bubbles without exposing full traces or repeating active tools', async () => {
  const before = turn([thought('Check boundaries. Inspect the provider.'), firstRead], false, {}, 'first')
  const { container, rerender } = render(transcript(before, turn([secondRead, command(false)])))
  expect(container.querySelectorAll('[data-slot="turn-step-toggle"]')).toHaveLength(1)
  expect(screen.getByRole('button', { name: /Running npm/ })).toBeTruthy()
  expect(container.textContent).not.toContain('Inspect the provider')
  rerender(transcript(before, turn([secondRead, command(true), text('Found the bug.'), thought('Next step.')])))
  const summary = await screen.findByRole('button', { name: /Read 2 files and ran 1 command/ })
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
  fireEvent.click(summary)
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(3)
  expect(screen.getByRole('button', { name: /Check boundaries/ })).toBeTruthy()
  expect(container.textContent).not.toContain('Inspect the provider')
  fireEvent.click(screen.getByRole('button', { name: /Check boundaries/ }))
  expect(await screen.findByText(/Inspect the provider/)).toBeTruthy()
  expect(container.querySelector('[data-slot="turn-live-activity"]')?.textContent).toContain('Next step')
})

it('settles into the same header, folds reasoning-only turns and preserves the answer node', async () => {
  const content = [thought('Checking. Longer explanation.'), text('Final answer')]
  const { container, rerender } = render(transcript(turn(content)))
  const header = container.querySelector('[data-slot="turn-header"]')
  const answer = await screen.findByText('Final answer')
  rerender(transcript(turn(content, false, { durationS: 76 })))
  const fold = await screen.findByRole('button', { name: /Worked for 1m 16s/ })
  expect(container.querySelector('[data-slot="turn-header"]')).toBe(header)
  expect(screen.getByText('Final answer')).toBe(answer)
  expect(container.textContent).not.toContain('Checking')
  expect(container.querySelector('[data-slot="aui_turn-duration"]')).toBeNull()
  fireEvent.click(fold)
  expect(screen.getByRole('button', { name: /Checking/ })).toBeTruthy()
  fireEvent.click(fold)
})

const failure = call('broken', 'terminal', { command: 'npm test' }, { exit_code: 2, error: 'Tests failed' })

const botScope = { workspaceMode: 'bots' as const, workspaceOwnerKey: 'bot:local::writer' }
const direct = { ...botScope, workspaceTabTitle: 'Bot Chat' }

it('unpins only the portal Bot Chat, not other threads with the same agent', () => {
  $selectedStoredSessionId.set('main')
  $botChatScopes.set({ main: botScope })
  const { container } = render(transcript(turn([text('Hello')], false)))
  const prompt = () => container.querySelector('[data-slot="aui_user-message-root"]')
  expect(prompt()?.hasAttribute('data-prompt-unpinned')).toBe(false)
  act(() => $botChatScopes.set({ main: direct }))
  expect(prompt()?.hasAttribute('data-prompt-unpinned')).toBe(true)
  expect(prompt()?.closest('[data-chat-mode="messages"]')).toBeTruthy()
  expect(container.querySelector('[data-slot="aui_user-prompt-pin"]')).toBeNull()
  act(() => $shellChoice.set(false))
  expect(prompt()?.hasAttribute('data-prompt-unpinned')).toBe(false)
  act(() => {
    $shellChoice.set(true)
    $selectedStoredSessionId.set('other')
  })
  expect(prompt()?.hasAttribute('data-prompt-unpinned')).toBe(false)
})

it('fits replies to their text on the left, across from the outgoing bubble', async () => {
  $selectedStoredSessionId.set('main')
  $botChatScopes.set({ main: direct })
  const { container } = render(transcript(turn([text('See you soon')], false)))
  const answer = await screen.findByText('See you soon')
  const sent = screen.getByText('edit me please')
  const reply = answer.closest('.aui-reply')!
  const prompt = sent.closest('[data-slot="aui_user-bubble-actions"]')!
  expect(getComputedStyle(reply).width).toBe('fit-content')
  expect(getComputedStyle(reply).marginInlineEnd).toBe('auto')
  expect(getComputedStyle(prompt).alignSelf).toBe('flex-end')
  expect(getComputedStyle(prompt).width).toBe('fit-content')
  act(() => $botChatScopes.set({ main: botScope }))
  expect(getComputedStyle(reply).width).not.toBe('fit-content')
})

it('keeps the plan itself but only offers coding controls in the work pane', async () => {
  $selectedStoredSessionId.set('work')
  $botChatScopes.set({ main: direct, work: botScope })
  const plan = [
    '# Implementation Plan',
    '1. Add the new date selector to the calendar toolbar with a label and keyboard navigation.',
    '2. Keep the previously selected date when navigating back from the weekly overview.',
    '3. Verify the date announced to screen readers matches the date shown in the toolbar.'
  ].join('\n')
  const view = { ...PRIMARY_SESSION_VIEW, kind: 'tile' as const, $storedId: atom<string | null>('main') }
  const { container } = render(
    <>
      <SessionViewProvider value={view}>{transcript(turn([text(plan)], false))}</SessionViewProvider>
      {transcript(turn([text(plan)], false))}
    </>
  )
  expect(await screen.findAllByRole('heading', { name: 'Implementation Plan' })).toHaveLength(2)
  const [chat, work] = container.querySelectorAll('[data-slot="thread"]')
  expect(work.querySelector('[data-slot="aui_detected-plan-bar"]')).toBeTruthy()
  expect(chat.querySelector('[data-slot="aui_detected-plan-bar"]')).toBeNull()
})

it('gives inline images a real measure and keeps the reaction picker on the reply', async () => {
  $selectedStoredSessionId.set('main')
  $botChatScopes.set({ main: direct })
  $reactionsEnabled.set(true)
  const attachment = userMessage()
  attachment.metadata.custom.attachmentRefs = ['@image:/photos/view.png']
  const reply = turn([text('![View](https://example.org/view.png)'), text('The view')], false)
  const { container } = render(
    <ThreadRuntime messages={[attachment, reply]}>
      <Thread />
    </ThreadRuntime>
  )
  await screen.findByText('The view')
  const frame = container.querySelector('[data-slot="aui_markdown-image"]')!
  expect(frame).toBeTruthy()
  expect(getComputedStyle(frame.closest('.aui-reply')!).width).toBe('100%')
  const outgoingMedia = container.querySelector('[data-slot="aui_user-attachments"]')!
  expect(getComputedStyle(outgoingMedia).alignSelf).toBe('flex-end')
  const picker = container.querySelector('[data-slot="aui_msg-reactions"]')!
  expect(getComputedStyle(picker.parentElement!).flexDirection).toBe('row-reverse')
  fireEvent.click(picker)
  expect(await screen.findByRole('button', { name: '👍' })).toBeTruthy()
})

it('shows typing, then just the reply without tool failures without changing work visibility', async () => {
  $selectedStoredSessionId.set('main')
  $botChatScopes.set({ main: direct })
  const interim = turn([text('Checking files')], false, { interim: true }, 'initial')
  const { container, rerender } = render(transcript(interim, turn([firstRead, failure, command(false)])))
  expect(container.textContent).not.toContain('Checking files')
  expect(container.querySelector('[data-slot="turn-header"]')).toBeNull()
  const typing = screen.getByRole('status', { name: 'Thinking' })
  expect(typing.textContent).toBe('')
  expect(typing.children).toHaveLength(3)
  expect(getComputedStyle(typing).display).toBe('flex')
  expect(container.querySelector('[data-slot="thread-timeline"]')).toBeNull()
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
  rerender(transcript(interim, turn([firstRead, failure, command(true), text('All done')], false, { durationS: 12 })))
  expect(await screen.findByText('All done')).toBeTruthy()
  expect(screen.queryByRole('status', { name: 'Thinking' })).toBeNull()
  expect(container.textContent).not.toContain('Checking files')
  expect(container.querySelector('[data-slot="turn-header"]')).toBeNull()
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
  expect($turnVisibility.get()).toBe('all')
})

it('reveals work from the add menu for this conversation alone, even with global Zen', async () => {
  setTurnVisibility('zen')
  $selectedStoredSessionId.set('main')
  $botChatScopes.set({ main: direct, second: { ...direct, workspaceOwnerKey: 'bot:local::editor' } })
  const { container } = render(
    <>
      {transcript(turn([text('Checking files'), command(false)]))}
      <PortalAttachMenu advanced disabled={false} onInsertText={vi.fn()} onOpenUrlDialog={vi.fn()} />
    </>
  )
  const toggle = async () => {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Add files or links' }))
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: 'Show work details' }))
  }
  await toggle()
  expect(await screen.findByRole('button', { name: /Running npm/ })).toBeTruthy()
  expect(container.textContent).toContain('Checking files')
  act(() => $selectedStoredSessionId.set('second'))
  expect(container.textContent).not.toContain('Checking files')
  act(() => $selectedStoredSessionId.set('main'))
  await toggle()
  expect(container.textContent).not.toContain('Checking files')
  expect($turnVisibility.get()).toBe('zen')
})

it('keeps failures visible even inside a folded mixed tool run', () => {
  const { container } = render(
    transcript(turn([text('Interim'), firstRead, failure, secondRead, text('Final')], false))
  )
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(1)
  expect(container.textContent).not.toContain('Interim')
  expect(container.textContent).toContain('Final')
})

it('does not relabel an interrupted reply as successful', () => {
  const { container } = render(
    transcript(turn([firstRead, text('Partial')], false, { interrupted: true, durationS: 12 }))
  )
  expect(container.textContent).toContain('You stopped after 12s')
  expect(container.textContent).not.toContain('Worked for')
  expect(container.textContent).toContain('Partial')
})

it('folds commentary even when the last work happened before it', async () => {
  const before = turn([firstRead, text('Sealed status')], false, { interim: true }, 'sealed')
  const { container } = render(transcript(before, turn([text('Actual answer')], false, { durationS: 65 })))
  expect(container.textContent).not.toContain('Sealed status')
  expect(await screen.findByText('Actual answer')).toBeTruthy()
  fireEvent.click(screen.getByRole('button', { name: /Worked for 1m 05s/ }))
  expect(await screen.findByText('Sealed status')).toBeTruthy()
})

it('keeps unresolved calls visible rather than counting them as successful', () => {
  const { container } = render(transcript(turn([command(false), text('Partial')], false, { interrupted: true })))
  expect(container.querySelector('[data-tool-row]')).toBeTruthy()
  expect(container.textContent).toContain('Partial')
})

it('switches visibility during work and restores history without replacing the thread', async () => {
  const interim = turn([text('Checking files')], false, { interim: true }, 'initial')
  const { container, rerender } = render(transcript(interim, turn([firstRead, failure, command(false)])))
  const header = container.querySelector('[data-slot="turn-header"]')
  expect(screen.getByRole('button', { name: /Running npm/ })).toBeTruthy()
  act(() => setTurnVisibility('hide-successful'))
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(1)
  expect(screen.getByRole('button', { name: /Running npm/ })).toBeTruthy()
  act(() => setTurnVisibility('hide-all'))
  expect(container.querySelector('[data-slot="turn-header"] button')).toBeNull()
  expect(container.querySelector('[data-slot="turn-live-activity"]')?.textContent).toContain('Running npm')
  expect(container.textContent).toContain('Checking files')
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
  act(() => setTurnVisibility('zen'))
  expect(container.querySelector('[data-slot="turn-live-activity"]')?.textContent).toContain('Running npm')
  expect(container.textContent).not.toContain('Checking files')
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
  rerender(transcript(interim, turn([firstRead, failure, command(true), text('In flight')])))
  await act(async () => {})
  expect(container.querySelector('[data-slot="turn-header"]')).toBe(header)
  expect(container.querySelector('[data-slot="turn-live-activity"]')?.textContent).toBe('Thinking')
  expect(container.textContent).not.toContain('In flight')
  const final = turn([firstRead, failure, command(true), text('Final result')], false, { durationS: 12 })
  rerender(transcript(interim, final))
  expect(await screen.findByText('Final result')).toBeTruthy()
  expect(container.textContent).not.toContain('Checking files')
  expect(container.querySelector('[data-slot="turn-header"]')).toBe(header)
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
  act(() => openFindBar())
  expect(await screen.findByText('Checking files')).toBeTruthy()
  expect($turnVisibility.get()).toBe('zen')
  act(() => closeFindBar())
  expect(container.textContent).not.toContain('Checking files')
  act(() => setTurnVisibility('all'))
  fireEvent.click(screen.getByRole('button', { name: /Worked for 12s/ }))
  expect(await screen.findByText('Checking files')).toBeTruthy()
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(3)
})

it('keeps the device disclosure when the local tool is hidden', () => {
  setTurnVisibility('zen')
  const device = call('local', 'terminal', { command: 'pwd', device: 'user' }, { exit_code: 0 })
  const { container } = render(transcript(turn([device, text('Done')], false)))
  expect(container.querySelector('[data-slot="tool-device-badge"]')).toBeTruthy()
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
})

it('shows one preview, not an extra Thinking label or a premature message footer', async () => {
  const { container } = render(transcript(turn([text('Interim progress'), thought('Inspect the results.')])))
  expect(await screen.findByText('Interim progress')).toBeTruthy()
  expect(container.querySelector('[data-slot="turn-live-activity"]')?.textContent).toBe('Inspect the results.')
  expect(container.querySelector('[data-slot="aui_msg-footer"]')).toBeNull()
})

it.each(['hide-all', 'zen'] as const)('offers one quiet disclosure through recovery in %s', async visibility => {
  setTurnVisibility(visibility)
  const missing = { ...command(false), completedAt: 123 }
  const patchError = call('edit', 'patch', {}, { error: 'No match' })
  const wait = call('wait', 'process_manage', { action: 'wait' })
  const delegate = call('worker', 'delegate_task', { tasks: [{ goal: 'Inspect fixtures' }] }, { error: 'Rejected' })
  const before = turn([missing, patchError, delegate], false, {}, 'sealed')
  const notice = {
    ...userMessage('notice', 'background process finished'),
    role: 'system',
    metadata: { custom: { asyncResultKind: 'process', asyncResult: 'fixture output' } }
  } as ThreadMessage
  const { container, rerender } = render(transcript(before, notice, turn([failure, wait])))
  const liveToggle = () => container.querySelector<HTMLButtonElement>('[data-slot="turn-live-activity"] button')!
  const headerToggle = () => screen.getByRole('button', { name: /Worked/ })
  expect(container.querySelector('[data-slot="turn-header"] button')).toBeNull()
  expect(container.querySelectorAll('[data-tool-row], [data-slot="aui_background-result"]')).toHaveLength(0)
  expect(liveToggle().getAttribute('aria-expanded')).toBe('false')
  fireEvent.click(liveToggle())
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(5)
  expect(container.querySelector('[data-slot="aui_background-result"]')).toBeTruthy()
  fireEvent.click(liveToggle())
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
  rerender(transcript(before, notice, turn([command(true), failure, text('Recovered answer')], false)))
  expect(await screen.findByText('Recovered answer')).toBeTruthy()
  expect(container.querySelector('[data-slot="turn-live-activity"]')).toBeNull()
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
  fireEvent.click(headerToggle())
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(4)
  expect(container.textContent).not.toContain('Result unavailable')
  act(() => setTurnVisibility('all'))
  act(() => setTurnVisibility(visibility))
  expect(headerToggle().getAttribute('aria-expanded')).toBe('false')
})

it.each(['all', 'hide-all', 'zen'] as const)(
  'streams Thinking, chain of thought, tool drafting, and active calls cleanly under Working in %s',
  async visibility => {
    vi.useFakeTimers()
    try {
      setTurnVisibility(visibility)
      $activeSessionId.set('session-live-stream')
      const editArgs = { path: 'src/portal-turn.tsx', old_string: 'before', new_string: 'after' }
      const editPending = call('edit-1', 'patch', editArgs)
      const editDone = call('edit-1', 'patch', editArgs, { diff: '--- a\n+++ b\n@@ -1 +1 @@\n-before\n+after' })
      const { container, rerender } = render(transcript(turn([])))
      const header = container.querySelector('[data-slot="turn-header"]')
      const live = container.querySelector('[data-slot="turn-live-activity"]')

      expect(header?.textContent).toMatch(/^Working for \d+s$/)
      expect(header?.querySelector('button')).toBeNull()
      expect(live?.textContent).toBe('Thinking')
      expect(live?.querySelector('.turn-shine')?.textContent).toBe('Thinking')

      rerender(transcript(turn([thought('Checking config.yaml.')])))
      await act(async () => {})
      expect(container.querySelector('[data-slot="turn-live-activity"]')).toBe(live)
      expect(live?.textContent).toBe('Checking config.yaml.')

      act(() => setSessionDraftingTool('session-live-stream', 'patch'))
      await act(async () => vi.advanceTimersByTimeAsync(250))
      expect(live?.textContent).toBe('Editing')
      expect(live?.querySelector('.turn-shine')?.textContent).toBe('Editing')
      expect(live?.querySelector('.codicon-edit')).toBeTruthy()

      rerender(transcript(turn([thought('Checking config.yaml.'), editPending])))
      await act(async () => {})
      expect(live?.textContent).toBe('Editing portal-turn.tsx')
      expect(live?.querySelector('.turn-shine')).toBeTruthy()
      if (visibility !== 'all') {
        expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
      }

      act(() => setSessionDraftingTool('session-live-stream', ''))
      rerender(transcript(turn([thought('Checking config.yaml.'), editDone])))
      await act(async () => {})
      expect(container.querySelector('[data-slot="turn-live-activity"]')).toBe(live)
      expect(live?.textContent).toBe('Thinking')
      expect(live?.querySelector('.codicon-thinking')).toBeTruthy()

      if (visibility !== 'all') {
        const liveButton = live?.querySelector('button')
        expect(liveButton?.getAttribute('aria-expanded')).toBe('false')
        fireEvent.click(liveButton!)
        expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(1)
        fireEvent.click(liveButton!)
        expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
      }

      rerender(
        transcript(turn([thought('Checking config.yaml.'), editDone, text('All set.')], false, { durationS: 12 }))
      )
      await act(async () => {})
      expect(container.querySelector('[data-slot="turn-live-activity"]')).toBeNull()
      expect(screen.getByRole('button', { name: /Worked for 12s/ })).toBeTruthy()
      expect(container.textContent).toContain('All set.')
    } finally {
      vi.useRealTimers()
    }
  }
)

it('groups a promptless page of recovered activity without swallowing the next user', async () => {
  setTurnVisibility('hide-all')
  const { container } = render(
    <ThreadRuntime
      messages={[
        turn([failure], false, {}, 'old'),
        userMessage('wake', '[IMPORTANT: Background process p finished (exit code 0).\nCommand: pwd\nOutput:\nok]'),
        turn([command(true), text('Recovered')], false),
        userMessage('real', 'Background process finished?')
      ]}
    >
      <Thread />
    </ThreadRuntime>
  )
  expect(await screen.findByText('Recovered')).toBeTruthy()
  expect(container.textContent).toContain('Background process finished?')
  expect(container.textContent).not.toContain('Command: pwd')
  expect(container.querySelectorAll('[data-tool-row]')).toHaveLength(0)
  expect(container.querySelectorAll('[data-slot="turn-header"]')).toHaveLength(1)
})

it('folds labeled bridge calls and empty delegation notices, but not an actionable failure', () => {
  setTurnVisibility('hide-all')
  const poll = call('poll', 'tool_call', {
    calls: [{ name: 'process_manage', arguments: { action: 'poll' } }],
    hermes_tool_labels: [{ app: 'Process', text: 'Polling process', name: 'process_manage' }]
  })
  const notice = toChatMessages([
    {
      role: 'user',
      content: '[ASYNC DELEGATION COMPLETE — probe]\nPrivate instructions',
      display_kind: 'async_delegation_complete'
    }
  ]).map(toRuntimeMessage)
  const failed = toRuntimeMessage({ id: 'blocked', role: 'assistant', parts: [], error: 'Sign in required' })
  const { container } = render(transcript(turn([poll], false, {}, 'work'), ...notice, failed))
  expect(container.querySelector('[data-slot="aui_error-card"]')).toBeTruthy()
  expect(container.textContent).not.toContain('Polling process')
  expect(container.textContent).not.toContain('background agent work finished')
  fireEvent.click(screen.getByRole('button', { name: /Worked/ }))
  expect(container.textContent).toContain('background agent work finished')
  expect(container.textContent).not.toContain('Private instructions')
})

it('retains a recovered result when tool-only messages coalesce', () => {
  const callPart = {
    type: 'tool-call' as const,
    toolName: 'terminal',
    toolCallId: 'run-1',
    args: { command: 'npm test' }
  }
  const missing = { ...callPart, completedAt: 123 }
  const restored = { ...callPart, result: { exit_code: 0 } }
  expect(concatToolPartsUnique([missing], [restored])).toEqual([restored])
})

it('expands the original interrupted calls even with the feed off, without duplicating a delegate', () => {
  setTurnVisibility('hide-all')
  $showToolActivity.set(false)
  const delegate = call('worker', 'delegate_task', { tasks: [{ goal: 'Inspect fixtures' }] })
  const local = { ...call('local', 'terminal', { command: 'pwd', device: 'user' }), completedAt: 42 }
  const { container } = render(
    transcript(
      turn([delegate, local], false, {}, 'first'),
      turn([delegate, text('Partial reply')], false, { interrupted: true, durationS: 12 })
    )
  )
  const toggle = screen.getByRole('button', { name: /You stopped after 12s/ })
  expect(toggle.querySelector('[data-slot="tool-device-badge"]')).toBeTruthy()
  expect(container.querySelectorAll('[data-delegate-card], [data-tool-row]')).toHaveLength(0)
  expect(container.textContent).toContain('Partial reply')
  fireEvent.click(toggle)
  expect(container.querySelectorAll('[data-delegate-card]')).toHaveLength(1)
  expect(container.textContent).toContain('Result unavailable')
  expect($showToolActivity.get()).toBe(false)
})
