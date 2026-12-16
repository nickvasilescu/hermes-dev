import { act, cleanup } from '@testing-library/react'
import { afterEach, describe, expect, it } from 'vitest'

import { clearAllSessionStates } from '@/store/session-states'
import { $sessionTriage, resetSessionTriageForTests, settleSessions, snoozeSessions } from '@/store/session-triage'

import { actRender, Harness, type HarnessHandle } from './index-test-utils'

const STORED = 'stored-chat-1'
const key = (id: string) => JSON.stringify(['', 'default', id])

// Settle means "done until I talk to it": background results never bring a chat back, so the one
// release that does — you writing to it — has to happen on the real send path.
describe('sending to a settled or snoozed chat makes it yours again', () => {
  afterEach(() => {
    cleanup()
    clearAllSessionStates()
    resetSessionTriageForTests()
  })

  it('an accepted send releases that chat, and leaves other filed chats alone', async () => {
    settleSessions([key(STORED), key('other')], 1)
    snoozeSessions([key('snoozed')], Date.now() + 3_600_000, 1)

    const requestGateway = async <T,>(method: string, params?: Record<string, unknown>): Promise<T> =>
      (method === 'prompt.submit' ? { status: 'started', submission_id: params?.submission_id } : {}) as T

    let handle: HarnessHandle | null = null
    await actRender(
      <Harness
        onReady={h => (handle = h)}
        refreshSessions={async () => undefined}
        requestGateway={requestGateway}
        storedSessionId={STORED}
      />
    )

    await act(async () => {
      await handle!.submitTextRaw('back to this one')
    })

    expect(Object.keys($sessionTriage.get()).sort()).toEqual([key('other'), key('snoozed')])
  })

  it('a refused send keeps the chat where it was', async () => {
    settleSessions([key(STORED)], 1)

    const requestGateway = async <T,>(method: string): Promise<T> => {
      if (method === 'prompt.submit') {
        throw new Error('refused')
      }

      return {} as T
    }

    let handle: HarnessHandle | null = null
    await actRender(
      <Harness
        onReady={h => (handle = h)}
        refreshSessions={async () => undefined}
        requestGateway={requestGateway}
        storedSessionId={STORED}
      />
    )

    await act(async () => {
      await handle!.submitTextRaw('this one fails')
    })

    expect(Object.keys($sessionTriage.get())).toEqual([key(STORED)])
  })
})
