import assert from 'node:assert/strict'

import { test } from 'vitest'

import { spliceRegistrySessionRows, tagPrimaryAggregateRows, withUncoveredConnections } from './profile-session-routing'

test('an unpinned reconnect keeps the remote primary identity before the renderer restores its pin', async () => {
  const base = { sessions: [{ id: 'local-chat', profile: 'default' }] }
  const owner = await tagPrimaryAggregateRows(base, async () => ({ connectionId: 'orgo', mode: 'remote' }), null)
  assert.equal(owner, 'orgo')
  assert.equal((base.sessions[0] as { connection_id?: string }).connection_id, 'orgo')
})

test('the same registry route is one owner even while only one install probe has answered', () => {
  const row = { id: 'chat', connection_id: 'orgo', profile: 'default' }
  const rows = [row]
  spliceRegistrySessionRows(rows, [row], { default: 1 }, { primaryBackendId: 'host' })
  assert.deepEqual(rows, [row])
})

test('registry splice keeps independently owned twins and skips a repeat of the primary route', () => {
  const remote = { id: 'shared', profile: 'default', connection_id: 'orgo' }
  const local = { ...remote, connection_id: 'local' }
  const rows = [remote]
  spliceRegistrySessionRows(rows, [local, remote], { default: 1 })
  assert.deepEqual(rows, [remote, local])
})

test('the direct remote sidebar answer stamps its serving route on every bare row', () => {
  const slice = () => ({ sessions: [{ id: 'chat' }, { id: 'other', connection_id: 'studio' }] })
  const response = { recents: slice(), cron: slice(), messaging: slice() }
  withUncoveredConnections({ path: '/api/profiles/sessions/sidebar' }, response, [{ id: 'orgo' }], 'orgo')
  for (const page of Object.values(response)) {
    assert.deepEqual(page.sessions.map(row => row.connection_id), ['orgo', 'studio'])
    assert.deepEqual((page as { uncovered_connections?: string[] }).uncovered_connections, [])
  }
})
