import { afterEach, describe, expect, it } from 'vitest'

import { backgroundChatTiles, singleChatIntent, singleChatMode } from './single-chat-mode'
import { setTabStripDefault } from './tabstrip-prefs'

afterEach(() => setTabStripDefault('auto'))

describe('single-chat mode', () => {
  it('is on only while the tab strip resolves to Never', () => {
    setTabStripDefault('auto')
    expect(singleChatMode()).toBe(false)

    setTabStripDefault('never')
    expect(singleChatMode()).toBe(true)

    setTabStripDefault('always')
    expect(singleChatMode()).toBe(false)
  })

  it('opens tab and stack intents in place, and leaves the others alone', () => {
    setTabStripDefault('never')

    expect(singleChatIntent('tab', 'sessions')).toBe('in-place')
    expect(singleChatIntent('stack', 'sessions')).toBe('in-place')
    expect(singleChatIntent('main', 'sessions')).toBe('main')
    expect(singleChatIntent('in-place', 'sessions')).toBe('in-place')
  })

  it('keeps Bot Mode tab routing and upstream behaviour with tabs on', () => {
    setTabStripDefault('never')
    expect(singleChatIntent('stack', 'bots')).toBe('stack')

    setTabStripDefault('auto')
    expect(singleChatIntent('tab', 'sessions')).toBe('tab')
  })

  it('lists the session tiles hidden behind the front pane, never main or the front tile', () => {
    expect(
      backgroundChatTiles(
        { active: 'session-tile:b', panes: ['workspace', 'session-tile:a', 'session-tile:b', 'artifacts'] },
        'session-tile:'
      )
    ).toEqual(['a'])

    expect(
      backgroundChatTiles({ active: 'workspace', panes: ['workspace', 'session-tile:a'] }, 'session-tile:')
    ).toEqual(['a'])
  })
})
