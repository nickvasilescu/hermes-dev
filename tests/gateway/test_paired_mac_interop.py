"""Desktop workspace integration: a real JS signature, Ask decision, grant, shell and release.

Run with Desktop dependencies installed. The only command the test peer accepts is a fixed printf.
Neither the live Desktop nor a Photon account participates.
"""
import asyncio
import json
import os
from pathlib import Path
import shutil
import subprocess

import pytest

from gateway import paired_mac as mac
from tests.gateway.test_user_device_bridge import _DesktopDevice, _close, _descriptor
from tests.gateway import test_user_device_bridge as bridge_fixtures
from tui_gateway.connection_capabilities import apply_client_capabilities
from tools.user_device.routes import DeviceRequestError

device_chat = bridge_fixtures.device_chat

DESKTOP = Path(__file__).resolve().parents[2] / 'apps' / 'desktop'
COMMAND = 'printf "%s" "$MAC_TEST_NONCE"'


@pytest.mark.platforms('posix')
@pytest.mark.asyncio
async def test_desktop_signs_and_enforces_approval(device_chat, tmp_path, monkeypatch):
    node = shutil.which('node')
    if not node or not (DESKTOP / 'node_modules/tsx').exists():
        pytest.skip('Requires Node and the Desktop workspace dependencies')
    assert node
    client = _DesktopDevice(asyncio.get_running_loop())
    chat = await device_chat(client)
    device = dict(_descriptor(tmp_path, chat.work), os='macos', connection_id='test-ssh', mode='ask')
    nonce = os.urandom(16).hex()
    peer = await asyncio.create_subprocess_exec(
        node, '--import', 'tsx', '--input-type=module', '-e', PEER, cwd=DESKTOP,
        env={'PATH': os.environ['PATH'], 'HOME': str(tmp_path), 'MAC_TEST_NONCE': nonce},
        stdin=subprocess.PIPE, stdout=subprocess.PIPE)
    connection = client.connection
    assert connection is not None

    async def rpc(frame):
        assert peer.stdin is not None and peer.stdout is not None
        peer.stdin.write(json.dumps(frame).encode() + b'\n')
        await peer.stdin.drain()
        return json.loads(await asyncio.wait_for(peer.stdout.readline(), timeout=5))

    async def answer(frame):
        result = await rpc(frame)
        await connection.dispatch({'jsonrpc': '2.0', 'id': frame['id'], **result})

    def send(frame):
        if frame.get('method', '').startswith('device.'):
            asyncio.run_coroutine_threadsafe(answer(frame), client.loop).result(timeout=7)
        return True

    try:
        challenge = apply_client_capabilities(client, {})['mac_challenge']
        proofs = await rpc(dict(device=device, challenge=challenge))
        response = apply_client_capabilities(client, dict(device=device, mac_pairings=proofs))
        assert response['mac_profiles'] == ['default']
        monkeypatch.setattr(client, 'write', send)
        routes = []
        for idx in (1, 2):
            mac.capture(chat.authority, idx, {}, transport=client)
            routes.append(chat.authority.paired_mac.pending.pop(idx))
        first, second = routes
        params = dict(device_id=device['device_id'], tool='terminal', summary=COMMAND, detail=COMMAND)
        reply = await asyncio.to_thread(first.request, 'device.authorize', params, timeout=5)
        assert reply['scope'] == 'once'
        command = dict(device_id=device['device_id'], grant=reply['grant'], exec_id='probe', command=COMMAND, timeout_s=3)
        with pytest.raises(DeviceRequestError, match='another chat'):
            await asyncio.to_thread(second.request, 'device.exec', command, timeout=5)
        result = await asyncio.to_thread(first.request, 'device.exec', command, timeout=5)
        assert result['exit_code'] == 0 and result['output'] == nonce
        released = await asyncio.to_thread(first.request, 'device.release', command, timeout=5)
        assert released['released']
        with pytest.raises(DeviceRequestError, match='Unknown grant'):
            await asyncio.to_thread(first.request, 'device.exec', command, timeout=5)
    finally:
        try:
            if peer.stdin:
                peer.stdin.close()
            await asyncio.wait_for(peer.wait(), timeout=5)
        finally:
            if peer.returncode is None:
                peer.kill()
                await peer.wait()
            await _close(chat)


PEER = r'''
import { createInterface } from 'node:readline'
import assert from 'node:assert/strict'
import { signPairings, withPairing } from './electron/user-device/pairing.ts'
import { UserDeviceAuthority } from './electron/user-device/authority.ts'
import { runDeviceExec } from './electron/user-device/executor.ts'
import { userDeviceAgentKey } from '../shared/src/user-device.ts'
const lines = createInterface({ input: process.stdin })
const command = 'printf "%s" "$MAC_TEST_NONCE"'
const agent = { connectionId: 'test-ssh', profile: 'default' }
const sender = '+15550100123'
let authority
for await (const line of lines) {
  const {device, challenge, method, params} = JSON.parse(line)
  if (challenge && !authority) {
    const deviceId = device.device_id
    const pairings = withPairing({}, userDeviceAgentKey(agent), {sender, dm: `any;-;${sender}`})
    authority = new UserDeviceAuthority({
      agents: {}, deviceId, shell: () => '/bin/bash', run: runDeviceExec,
      paired: (owner, id) => owner.profile === agent.profile && id.startsWith(`paired:1:${challenge}:desktop:`),
      execHost: () => ({ spawnCwd: process.env.HOME, isWindows: false, env: { MAC_TEST_NONCE: process.env.MAC_TEST_NONCE } })
    })
    console.log(JSON.stringify(signPairings(process.env.HOME, {deviceId, pairings}, agent.connectionId, challenge)))
    continue
  }
  assert.equal(params.profile, agent.profile)
  let answer
  if (method === 'device.authorize') {
    assert.equal(params.detail, command)
    assert.deepEqual(authority.authorize(params, agent), {ok:true, result:{ask:true}})
    // The fixture stands in for clicking Allow once, only for this exact test command.
    answer = authority.grant(agent, params.session_id, 'once')
  } else if (method === 'device.exec') {
    assert.equal(params.command, command)
    answer = await authority.exec(params, agent)
  } else {
    assert.equal(method, 'device.release')
    answer = authority.release(params, agent)
  }
  console.log(JSON.stringify(answer.ok ? {result:answer.result} : {error:answer}))
}
'''
