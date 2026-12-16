import { expect, it } from 'vitest'

import { CanonicalDesktopProtocol } from './canonical-protocol'

const selection = { execution_target: 'test-sandbox', execution_repository: 'example/app', execution_base: 'main' }

it('ships the cloud target on the GUI frame and keeps its retry identity distinct from Local', () => {
  const protocol = new CanonicalDesktopProtocol()
  const local = { cwd: '/work/repo', cwd_explicit: true, profile: 'dev', source: 'desktop' }
  const cloud = { ...local, ...selection }
  const frame = protocol.prepare('session.create', cloud)

  expect(frame).toMatchObject({ ...cloud, source: 'gui' })
  expect(protocol.prepare('session.create', cloud)).toEqual(frame)
  expect(protocol.prepare('session.create', local).request_id).not.toBe(frame.request_id)
  expect(protocol.prepare('session.create', { ...cloud, execution_base: 'dev' }).request_id).not.toBe(frame.request_id)
})

it('requires a matching mapping on create but can still resume a legacy cloud receipt', () => {
  const protocol = new CanonicalDesktopProtocol()
  const snapshot = (launch_request: Record<string, unknown>) => ({
    info: { launch_request, terminal_backend: selection.execution_target },
    session_id: 'cloud-comparison'
  })
  const legacy = { execution_target: selection.execution_target }

  for (const launch of [
    legacy,
    { ...selection, execution_base: 'dev' },
    { ...selection, execution_repository: 'other/app' }
  ]) {
    expect(() => protocol.result('session.create', selection, snapshot(launch))).toThrow(/cloud/i)
  }

  expect(() => protocol.result('session.resume', {}, snapshot(legacy))).not.toThrow()
  expect(() => protocol.result('session.resume', {}, snapshot({ ...legacy, execution_base: 'dev' }))).toThrow(/cloud/i)
})
