// @vitest-environment jsdom
import { MessagePrimitive, type ThreadMessage, ThreadPrimitive } from '@assistant-ui/react'
import { act, cleanup, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'

import { hiddenPaneProps } from '@/components/pane-shell/pane-visibility'
import { $shellChoice } from '@/store/shell-variant'

import { MarkdownTextContent } from './markdown-text'
import { assistantMessage, stubThreadEnvironment, ThreadRuntime } from './test-utils'
import { MESSAGE_PARTS_COMPONENTS } from './thread/message-parts'

const AssistantMessage = () => <MessagePrimitive.Parts components={MESSAGE_PARTS_COMPONENTS} />

function reply(id: string, text: string, running = true) {
  const row = assistantMessage()
  const message = {
    ...row,
    id,
    content: [{ type: 'text', text }],
    status: running ? { type: 'running' } : row.status
  } as ThreadMessage

  return (
    <ThreadRuntime messages={[message]}>
      <ThreadPrimitive.Messages components={{ AssistantMessage, UserMessage: () => null }} />
    </ThreadRuntime>
  )
}

beforeEach(() => {
  stubThreadEnvironment()
  $shellChoice.set(true)
})

afterEach(() => {
  cleanup()
  window.document.documentElement.removeAttribute('data-renderer-animations-paused')
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  $shellChoice.set(null)
})

it('fades only newly appended blocks, never delaying or re-animating inline text', async () => {
  const animate = vi.spyOn(Element.prototype, 'animate')
  const { rerender } = render(reply('blocks', 'First'))
  const first = await screen.findByText('First')
  expect(animate.mock.contexts).toEqual([first])
  expect(animate).toHaveBeenCalledWith([{ opacity: 0 }, { opacity: 1 }], { duration: 600, easing: 'ease-out' })

  rerender(reply('blocks', 'First **paragraph**'))
  expect((await screen.findByText('paragraph')).parentElement).toBe(first)
  expect(animate).toHaveBeenCalledTimes(1)

  rerender(reply('blocks', 'First **paragraph**\n\n## Heading\n\n- Item'))
  const heading = await screen.findByRole('heading', { name: 'Heading' })
  const list = screen.getByRole('list')
  await waitFor(() => expect(animate.mock.contexts).toEqual([first, heading, list]))
})

it('skips the remounted reply, including blocks received while away, but keeps fading new blocks', async () => {
  const animate = vi.spyOn(Element.prototype, 'animate')
  const initial = render(reply('switch', 'Already shown'))
  await screen.findByText('Already shown')
  initial.unmount()
  animate.mockClear()

  const back = 'Already shown\n\nWhile away'
  const { rerender } = render(reply('switch', back))
  await screen.findByText('While away')
  expect(animate).not.toHaveBeenCalled()

  rerender(reply('switch', `${back} continued\n\nNew`))
  const fresh = await screen.findByText('New')
  await waitFor(() => expect(animate.mock.contexts).toEqual([fresh]))
})

it('does not play or queue fades in a hidden keep-alive thread', async () => {
  const animate = vi.spyOn(Element.prototype, 'animate')
  const pane = (hidden: boolean, text: string) => <div {...hiddenPaneProps(hidden)}>{reply('kept', text)}</div>
  const { rerender } = render(pane(true, 'Background'))
  await screen.findByText('Background')
  rerender(pane(false, 'Background\n\nForeground'))
  const fresh = await screen.findByText('Foreground')
  expect(animate.mock.contexts).toEqual([fresh])
})

it.each(['classic', '(prefers-reduced-motion: reduce)', '(forced-colors: active)', 'paused'])(
  'leaves the full stream visible without fading under %s',
  async mode => {
    $shellChoice.set(mode !== 'classic')
    window.document.documentElement.toggleAttribute('data-renderer-animations-paused', mode === 'paused')
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === mode,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn()
    }))
    const animate = vi.spyOn(Element.prototype, 'animate')
    const { rerender } = render(reply(mode, 'One'))
    await screen.findByText('One')
    rerender(reply(mode, 'One\n\nTwo'))
    await screen.findByText('Two')
    expect(animate).not.toHaveBeenCalled()
  }
)

it('does not fade history, reasoning or blocks added at settlement', async () => {
  const animate = vi.spyOn(Element.prototype, 'animate')
  render(reply('history', 'Earlier answer', false))
  render(<MarkdownTextContent isRunning scratchpad text="Reasoning" />)
  await screen.findByText('Earlier answer')
  await screen.findByText('Reasoning')
  expect(animate).not.toHaveBeenCalled()

  const { rerender } = render(reply('settling', 'Live'))
  const live = await screen.findByText('Live')
  rerender(reply('settling', 'Live\n\nSettled', false))
  await screen.findByText('Settled')
  expect(screen.getByText('Live')).toBe(live)
  expect(animate.mock.contexts).toEqual([live])
})

it('leaves a live part still after switching to classic', async () => {
  const animate = vi.spyOn(Element.prototype, 'animate')
  const { rerender } = render(reply('shell-switch', 'Portal'))
  const first = await screen.findByText('Portal')
  act(() => $shellChoice.set(false))
  rerender(reply('shell-switch', 'Portal\n\nClassic'))
  await screen.findByText('Classic')
  expect(animate.mock.contexts).toEqual([first])
})
