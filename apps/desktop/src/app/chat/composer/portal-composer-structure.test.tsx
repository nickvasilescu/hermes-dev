// @vitest-environment jsdom
import { AssistantRuntimeProvider, useExternalStoreRuntime } from '@assistant-ui/react'
import type { ThreadMessageLike } from '@assistant-ui/react'
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { atom } from 'nanostores'
import { useLayoutEffect } from 'react'
import { MemoryRouter } from 'react-router'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { I18nProvider } from '@/i18n'
import { $approvalModes } from '@/store/approval-mode'
import { clearClarifyRequest, setClarifyRequest } from '@/store/clarify'
import { $gateway } from '@/store/gateway'
import { setInterfaceMode } from '@/store/interface-mode'
import { clearAllPrompts, setApprovalRequest } from '@/store/prompts'
import { rememberServerRequest, resetServerRequestsForTests } from '@/store/server-requests'
import { $gatewayState, $selectedStoredSessionId } from '@/store/session'
import { $botChatScopes } from '@/store/session-states'
import { $shellChoice } from '@/store/shell-variant'
import { $retainedTodosBySession } from '@/store/todos'

import { PortalComposer } from './portal/portal-composer'
import type { ChatBarState } from './types'

import { ChatBar } from './index'

const state: ChatBarState = {
  model: { canSwitch: false, model: '', provider: '' },
  tools: { enabled: false, label: '' },
  voice: { enabled: true, active: false }
}

function useRuntime() {
  return useExternalStoreRuntime({
    convertMessage: (message: ThreadMessageLike) => message,
    isRunning: false,
    messages: [] as ThreadMessageLike[],
    onNew: async () => {}
  })
}

interface HarnessProps {
  disabled?: boolean
  busy?: boolean
  onCancel?: () => void
  sessionId?: string
}

function Harness({ busy = false, disabled = false, onCancel = vi.fn(), sessionId = 'rt-1' }: HarnessProps) {
  const runtime = useRuntime()

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <I18nProvider configClient={null} initialLocale="en">
          <ChatBar
            busy={busy}
            disabled={disabled}
            gateway={null}
            onCancel={onCancel}
            onSubmit={vi.fn(async () => true)}
            sessionId={sessionId}
            state={state}
          />
        </I18nProvider>
      </MemoryRouter>
    </AssistantRuntimeProvider>
  )
}

function renderPortal(sessionId = 'rt-1') {
  $shellChoice.set(true)

  return render(<Harness sessionId={sessionId} />)
}

beforeEach(() => {
  setInterfaceMode('advanced')
})

afterEach(() => {
  cleanup()
  clearAllPrompts()
  clearClarifyRequest('ask', 'rt-1')
  $retainedTodosBySession.set({})
  $botChatScopes.set({})
  $selectedStoredSessionId.set(null)
  $gatewayState.set('idle')
  $shellChoice.set(null)
  setInterfaceMode('simple')
  $approvalModes.set({})
  $gatewayState.set('idle')
})

describe('portal composer card structure (HADESK-378)', () => {
  it('keeps the Bot Chat composer to add, dictation and voice or send until details are requested', async () => {
    $selectedStoredSessionId.set('bot-main')
    $botChatScopes.set({
      'bot-main': { workspaceMode: 'bots', workspaceOwnerKey: 'bot:default', workspaceTabTitle: 'Bot Chat' }
    })
    const { container } = renderPortal()
    const editor = screen.getByRole('textbox', { name: 'Message Hermes' })
    const surface = editor.closest('[data-slot="composer-surface"]')!
    expect(getComputedStyle(surface).paddingBlock).toBe('0.25rem')
    expect(container.querySelector('[data-slot="portal-composer-model-slot"]')).toBeNull()
    expect(container.querySelector('[data-slot="status-drawer-toggle"]')).toBeNull()
    expect(screen.getByRole('button', { name: 'Dictate' })).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Talk to Hermes' })).toBeTruthy()
    expect(container.querySelector('[data-slot="portal-composer-placeholder"]')?.textContent).toBe('Message Hermes')
    editor.textContent = 'Hello'
    fireEvent.input(editor)
    expect(await screen.findByRole('button', { name: 'Send' })).toBeTruthy()
    fireEvent.pointerDown(screen.getByRole('button', { name: 'Add files or links' }))
    expect(await screen.findByRole('menuitem', { name: 'Files and photos' })).toBeTruthy()
    fireEvent.click(screen.getByRole('menuitemcheckbox', { name: 'Show work details' }))
    expect(container.querySelector('[data-slot="portal-composer-model-slot"]')).toBeTruthy()
    expect(container.querySelector('[data-slot="status-drawer-toggle"]')).toBeTruthy()
    expect(getComputedStyle(surface).paddingBlock).not.toBe('0.25rem')
    expect(screen.getByRole('textbox', { name: 'Message Hermes' })).toBe(editor)
    expect(editor.textContent).toBe('Hello')
  })

  it('keeps approval and clarify actions in the quiet dock, but not work checklists', async () => {
    $selectedStoredSessionId.set('bot-safe')
    $botChatScopes.set({
      'bot-safe': { workspaceMode: 'bots', workspaceOwnerKey: 'bot:default', workspaceTabTitle: 'Bot Chat' }
    })
    $retainedTodosBySession.set({ 'rt-1': [{ id: 'todo', content: 'Work checklist', status: 'in_progress' }] })
    setApprovalRequest({ command: 'pwd', description: 'Check folder', requestId: 'check', sessionId: 'rt-1' })
    setClarifyRequest({
      questions: [{ choices: ['Yes', 'No'], multiSelect: false, qid: 'q', question: 'Continue?' }],
      requestId: 'ask',
      sessionId: 'rt-1'
    })
    renderPortal()
    expect(await screen.findByRole('button', { name: 'Review' })).toBeTruthy()
    expect(screen.getByRole('button', { name: /Confirm and continue/ })).toBeTruthy()
    expect(screen.getByText('Continue?')).toBeTruthy()
    expect(screen.queryByRole('button', { name: /Previous tasks/ })).toBeNull()
  })

  it('reopens only its own question, keeps a replayed lock and prevents resubmission across remount', async () => {
    const ask = {
      requestId: 'ask',
      sessionId: 'rt-1',
      questions: [{ qid: 'q', question: 'Which target?', choices: ['Lab', 'Demo'], multiSelect: false }]
    }
    let finish!: () => void
    const lock = vi.fn(
      () =>
        new Promise<void>(resolve => {
          finish = resolve
        })
    )
    const request = (method: string) => (method === 'clarify.lock' ? lock() : Promise.resolve({}))
    const respond = vi.fn()
    try {
      $gateway.set({ request } as never)
      setClarifyRequest(ask)
      const { rerender, container } = renderPortal('rt-2')
      expect(screen.queryByText('Which target?')).toBeNull()
      const open = () => rerender(<Harness busy sessionId="rt-1" />)
      act(() => setClarifyRequest({ ...ask, lockedAnswers: { q: 'Lab' } }))
      open()
      expect(screen.getByText('Which target?')).toBeTruthy()
      const submit = () => screen.getByRole('button', { name: /Confirm and continue/ }) as HTMLButtonElement
      await waitFor(() => expect(submit().disabled).toBe(false))
      fireEvent.click(submit())
      rerender(<Harness sessionId="rt-2" />)
      open()
      expect(submit().disabled).toBe(true)
      expect(lock).toHaveBeenCalledTimes(1)
      await act(async () => finish())
      expect(container.querySelector('[data-clarify-batch]')).toBeNull()
      rememberServerRequest({ id: 'ask', method: 'clarify', params: {}, fail: vi.fn(), respond })
      act(() => setClarifyRequest(ask))
      fireEvent.click(screen.getByRole('button', { name: 'Skip' }))
      expect(respond).toHaveBeenCalledExactlyOnceWith({})
      expect(screen.queryByText('Which target?')).toBeNull()
    } finally {
      cleanup()
      resetServerRequestsForTests()
      $gateway.set(null)
    }
  })

  it('keeps Stop wired in the main chat during a run', () => {
    $shellChoice.set(true)
    $selectedStoredSessionId.set('active-bot')
    $botChatScopes.set({
      'active-bot': { workspaceMode: 'bots', workspaceOwnerKey: 'bot:default', workspaceTabTitle: 'Bot Chat' }
    })
    const cancel = vi.fn()
    const { container } = render(<Harness busy onCancel={cancel} />)
    expect(container.querySelector('[data-slot="portal-composer-model-slot"]')).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: 'Stop' }))
    expect(cancel).toHaveBeenCalledOnce()
  })

  it('renders no sub-row under the card in Engineer mode', () => {
    const { container } = renderPortal()
    const card = container.querySelector<HTMLElement>("[data-slot='composer-surface']")

    expect(card).toBeTruthy()
    // Engineer's folder and approval mode live in the bottom status bar, so nothing is
    // duplicated under the card: it stays a single 52–54px bar in the shell.
    expect(container.querySelector("[data-slot='portal-composer-engineer-row']")).toBeNull()
    expect(container.querySelector("[data-slot='portal-composer-simple-row']")).toBeNull()
    expect(container.querySelector('.portal-composer-meta')).toBeNull()
  })

  it('keeps the card to the queued line, chips and one add · field · tools lane', () => {
    const { container } = renderPortal()
    const card = container.querySelector<HTMLElement>("[data-slot='composer-surface']")

    for (const slot of [
      'composer-leading-actions',
      'composer-tools',
      'composer-trailing-actions',
      'composer-rich-input'
    ]) {
      expect(card!.querySelector(`[data-slot='${slot}']`)).toBeTruthy()
    }

    // The sub-row slots are NOT in there.
    expect(card!.querySelector("[data-slot='portal-composer-engineer-row']")).toBeNull()
    expect(card!.querySelector("[data-slot='portal-composer-simple-row']")).toBeNull()
  })

  it('renders the amber `Approvals off` chip outside the card in Simple mode', async () => {
    setInterfaceMode('simple')
    $approvalModes.set({ 'local::default': 'off' })

    const { container } = renderPortal()
    const card = container.querySelector<HTMLElement>("[data-slot='composer-surface']")
    const chip = container.querySelector<HTMLElement>('.portal-approvals-off')

    expect(card).toBeTruthy()
    // The card itself stays a single 52–54px bar; the warning sits under it, outside the card.
    expect(container.querySelector("[data-slot='portal-composer-engineer-row']")).toBeNull()
    expect(container.querySelector('.portal-composer-meta')).toBeNull()
    expect(chip).toBeTruthy()
    expect(card!.contains(chip)).toBe(false)
    expect(chip!.textContent).toContain('Approvals off')
    expect(chip!.getAttribute('data-testid')).toBe('composer-approval-pill')

    $gatewayState.set('open')
    fireEvent.pointerDown(chip!, { button: 0, ctrlKey: false })
    expect(await screen.findByRole('menuitemradio', { name: /Manual/i })).toBeTruthy()
  })

  it('keeps a Simple-mode warning while the agent gateway is down and its mode is unread', () => {
    // No socket is open in this harness: an agent once read as Off whose gateway dropped must
    // not lose its warning to an assumed Smart.
    setInterfaceMode('simple')
    $approvalModes.set({})

    const { container } = renderPortal()
    const chip = container.querySelector<HTMLElement>('.portal-approvals-off')

    expect(chip).toBeTruthy()
    expect(chip!.textContent).toContain('Approvals unknown')
  })

  it('renders nothing under the card in Simple mode while approvals are on', () => {
    setInterfaceMode('simple')
    $approvalModes.set({ 'local::default': 'smart' })

    const { container } = renderPortal()

    expect(container.querySelector("[data-slot='portal-composer-engineer-row']")).toBeNull()
    expect(container.querySelector("[data-slot='portal-composer-simple-row']")).toBeNull()
    expect(container.querySelector('.portal-composer-meta')).toBeNull()
    expect(container.querySelector('.portal-approvals-off')).toBeNull()
  })
})

function DictatingComposer({
  draft = '',
  partial,
  status = 'recording'
}: {
  draft?: string
  partial?: string
  status?: 'recording' | 'transcribing'
}) {
  const runtime = useRuntime()

  useLayoutEffect(() => {
    runtime.thread.composer.setText(draft)
  }, [draft, runtime])

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <MemoryRouter>
        <I18nProvider configClient={null} initialLocale="en">
          <PortalComposer
            announce={() => {}}
            attachments={[]}
            autoSpeak={false}
            busy={false}
            canSteer={false}
            canSubmit
            composing={false}
            conversation={{
              active: false,
              levelStore: atom(0),
              muted: false,
              onEnd: vi.fn(),
              onStart: vi.fn(),
              onStopTurn: vi.fn(),
              onToggleMute: vi.fn(),
              status: 'idle'
            }}
            dictation={{
              activity: { elapsedSeconds: 2, levelStore: atom(0.4), partial, status },
              cancel: vi.fn(),
              status,
              stop: vi.fn(),
              stopAndSend: vi.fn()
            }}
            disabled={false}
            editorRef={{ current: null }}
            hasComposerPayload={false}
            input={
              <div contentEditable data-slot="composer-rich-input" role="textbox" suppressContentEditableWarning>
                {draft}
              </div>
            }
            model={{ canSwitch: false, model: 'm', provider: 'p' }}
            onDictate={vi.fn()}
            onInsertText={vi.fn()}
            onOpenUrlDialog={vi.fn()}
            onQueue={vi.fn()}
            onRemoveAttachment={vi.fn()}
            onStartConversation={vi.fn()}
            onSteer={vi.fn()}
            onStop={vi.fn()}
            onToggleAutoSpeak={vi.fn()}
            queuedOverlapsDrawer={false}
            queuedPrompts={[]}
            region={null}
            scopeKey="s"
          />
        </I18nProvider>
      </MemoryRouter>
    </AssistantRuntimeProvider>
  )
}

describe('portal composer while dictating (HADESK-378)', () => {
  it('renders the strip alone: no `+` and no tool lane beside it', () => {
    const { container } = render(<DictatingComposer />)
    const body = container.querySelector<HTMLElement>("[data-slot='portal-composer-body']")

    expect(body?.hasAttribute('data-dictating')).toBe(true)
    expect(body?.hasAttribute('data-empty')).toBe(true)
    expect(container.querySelector('.portal-composer-add')).toBeNull()
    expect(container.querySelector('.portal-composer-tools')).toBeNull()
    expect(container.querySelector("[data-slot='portal-dictation-strip']")).toBeTruthy()
  })
})

describe('portal composer live dictation transcript (HADESK-621)', () => {
  it('stays a plain strip while the engine streams nothing', () => {
    const { container } = render(<DictatingComposer />)

    expect(container.querySelector("[data-slot='portal-dictation-transcript']")).toBeNull()
    expect(container.querySelector("[data-slot='portal-dictation-strip']")).toBeTruthy()
  })

  it('leaves the draft in the editor above the live words and the words alone in the pane', async () => {
    const { container } = render(<DictatingComposer draft="Hi, can you summarize" partial="three?" />)
    const editor = container.querySelector<HTMLElement>("[data-slot='composer-rich-input']")
    const pane = container.querySelector<HTMLElement>("[data-slot='portal-dictation-transcript']")
    const strip = container.querySelector<HTMLElement>("[data-slot='portal-dictation-strip']")

    // The draft keeps the editor it was typed in — never a second copy inside the pane.
    expect(editor!.textContent).toBe('Hi, can you summarize')
    await waitFor(() => expect(container.querySelector('.portal-composer-body')!.hasAttribute('data-empty')).toBe(false))
    expect(editor!.compareDocumentPosition(pane!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(pane!.textContent).toBe('three?')
    // Directly above the strip, inside the same card.
    expect(strip!.previousElementSibling).toBe(pane)
    expect(pane!.getAttribute('aria-live')).toBe('polite')
    expect(pane!.hasAttribute('data-live')).toBe(true)
  })

  it('grows with the hypothesis, settles on transcribe and leaves with the take', () => {
    const view = render(<DictatingComposer partial="three" />)

    view.rerender(<DictatingComposer partial="three four" />)

    const grown = view.container.querySelector<HTMLElement>("[data-slot='portal-dictation-transcript']")

    expect(grown!.textContent).toBe('three four')
    expect(grown!.querySelectorAll('.portal-dictation-transcript-word')).toHaveLength(2)

    // The stream stopped: the words stay, the reveal layer is dropped.
    view.rerender(<DictatingComposer partial="three four" status="transcribing" />)

    const settled = view.container.querySelector<HTMLElement>("[data-slot='portal-dictation-transcript']")

    expect(settled!.textContent).toBe('three four')
    expect(settled!.hasAttribute('data-live')).toBe(false)

    // Cancel / stop clears the partial with the take: the card is its plain strip again.
    view.rerender(<DictatingComposer />)
    expect(view.container.querySelector("[data-slot='portal-dictation-transcript']")).toBeNull()
    expect(view.container.querySelector("[data-slot='portal-dictation-strip']")).toBeTruthy()
  })
})

describe('portal composer placeholder while a composition is active (HADESK-431)', () => {
  it('hides the cycling headline from compositionstart until an empty compositionend', async () => {
    const { container } = renderPortal('rt-ime-hide')
    const editor = container.querySelector<HTMLElement>("[data-slot='composer-rich-input']")

    expect(editor?.textContent).toBe('')
    expect(container.querySelector("[data-slot='portal-composer-placeholder']")).toBeTruthy()

    fireEvent.compositionStart(editor!)
    await waitFor(() =>
      expect(container.querySelector("[data-slot='portal-composer-placeholder']")).toBeNull()
    )

    // Composition ended with nothing committed: the headline may return.
    fireEvent.compositionEnd(editor!)
    await waitFor(() =>
      expect(container.querySelector("[data-slot='portal-composer-placeholder']")).toBeTruthy()
    )
  })

  it('keeps the headline hidden when the composition commits text', async () => {
    const { container } = renderPortal('rt-ime-commit')
    const editor = container.querySelector<HTMLElement>("[data-slot='composer-rich-input']")

    fireEvent.compositionStart(editor!)
    editor!.textContent = 'こんにちは'
    await waitFor(() =>
      expect(container.querySelector("[data-slot='portal-composer-placeholder']")).toBeNull()
    )

    // The preedit became real draft text; the field is no longer empty.
    fireEvent.compositionEnd(editor!)
    await waitFor(() =>
      expect(container.querySelector("[data-slot='portal-composer-placeholder']")).toBeNull()
    )
    expect(editor!.textContent).toBe('こんにちは')
  })

  it('heals the reactive flag when a keydown proves the composition already ended', async () => {
    const { container } = renderPortal('rt-ime-heal')
    const editor = container.querySelector<HTMLElement>("[data-slot='composer-rich-input']")

    fireEvent.compositionStart(editor!)
    await waitFor(() =>
      expect(container.querySelector("[data-slot='portal-composer-placeholder']")).toBeNull()
    )

    // compositionend was missed; Chromium stamps isComposing=false on the next key.
    fireEvent.keyDown(editor!, { isComposing: false, key: 'a' })
    await waitFor(() =>
      expect(container.querySelector("[data-slot='portal-composer-placeholder']")).toBeTruthy()
    )
  })

  it('clears a stuck composing state when the session switches', async () => {
    $shellChoice.set(true)
    const view = render(<Harness sessionId="rt-ime-before" />)

    fireEvent.compositionStart(view.container.querySelector<HTMLElement>("[data-slot='composer-rich-input']")!)
    await waitFor(() =>
      expect(view.container.querySelector("[data-slot='portal-composer-placeholder']")).toBeNull()
    )

    view.rerender(<Harness sessionId="rt-ime-after" />)
    await waitFor(() =>
      expect(view.container.querySelector("[data-slot='portal-composer-placeholder']")).toBeTruthy()
    )
  })

  it('clears a stuck composing state when the editor becomes disabled', async () => {
    $shellChoice.set(true)
    $gatewayState.set('open')
    const view = render(<Harness sessionId="rt-ime-disabled" />)

    fireEvent.compositionStart(view.container.querySelector<HTMLElement>("[data-slot='composer-rich-input']")!)
    await waitFor(() =>
      expect(view.container.querySelector("[data-slot='portal-composer-placeholder']")).toBeNull()
    )

    view.rerender(<Harness disabled />)
    await waitFor(() =>
      expect(view.container.querySelector("[data-slot='portal-composer-placeholder']")).toBeTruthy()
    )
  })
})

describe('portal composer placeholder over a draft (#166717)', () => {
  it('takes the cycling headline down for a typed space, as the classic editor does', async () => {
    const { container } = renderPortal('rt-space')
    const editor = container.querySelector<HTMLElement>("[data-slot='composer-rich-input']")
    const placeholder = () => container.querySelector("[data-slot='portal-composer-placeholder']")

    expect(placeholder()).toBeTruthy()

    editor!.textContent = ' '
    fireEvent.input(editor!)
    await waitFor(() => expect(placeholder()).toBeNull())

    editor!.textContent = ''
    fireEvent.input(editor!)
    await waitFor(() => expect(placeholder()).toBeTruthy())
  })
})
