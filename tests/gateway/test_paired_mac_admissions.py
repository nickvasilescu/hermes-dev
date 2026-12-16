"""Exercise actual prompt submission and Spectrum line semantics, not just grant helpers."""
import asyncio
import json
import subprocess
from datetime import UTC, datetime
from pathlib import Path
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from gateway import paired_mac as mac
from tests.gateway import test_user_device_bridge as fixtures
from tests.gateway.orchestration.test_inbox import launch, remote
from tests.gateway.orchestration.test_threads import issue
from tests.gateway.test_paired_mac import DM, PHONE, pair
from tests.waiting import async_wait_until

pytest_plugins = ('tests.gateway.orchestration.test_threads',)
device_chat = fixtures.device_chat


@pytest.mark.asyncio
async def test_interactive_operator_submission_gets_only_its_own_live_route(device_chat, tmp_path):
    client = fixtures._DesktopDevice(asyncio.get_running_loop())
    chat = await device_chat(client)
    seen = []

    async def handle(event):
        seen.append(mac.for_turn(chat.authority, chat.session_id))
        return 'ok'

    try:
        device = dict(fixtures._descriptor(tmp_path, chat.work), os='macos', connection_id='cloud')
        assert pair(client, Ed25519PrivateKey.generate(), device) == ['default']
        chat.runner._handle_message = handle
        frame = {'id': 1, 'method': 'prompt.submit', 'params': {
            'session_id': chat.session_id, 'submission_id': 'actual-input', 'text': 'test'}}
        reply = await client.connection.dispatch(frame)
        assert 'result' in reply, reply
        await async_wait_until(lambda: seen and chat.session_id not in chat.authority.executing,
                               timeout=8, what='the live operator turn to finish')
        assert isinstance(seen[0], mac.MacRoute)
        assert seen[0].transport is client and seen[0].revoked
        assert 'result' in await client.connection.dispatch(frame)
        assert not chat.authority.paired_mac.pending and len(seen) == 1
    finally:
        await fixtures._close(chat)


@pytest.mark.asyncio
async def test_delegated_worker_cannot_borrow_paired_mac(host, tmp_path):
    client = remote(host)
    client.closed = False
    device = dict(fixtures._descriptor(tmp_path, tmp_path), os='macos', connection_id='orgo')
    assert pair(client, Ed25519PrivateKey.generate(), device) == ['default']
    handle = host.runner._handle_message
    routes = {}

    async def observe(event):
        sid = event.source.chat_id
        routes[sid] = mac.for_turn(host.owner.authority, sid)
        return await handle(event)

    host.runner._handle_message = observe
    started, = await issue(host, launch())
    worker = started['session_id']
    await async_wait_until(lambda: worker in routes, timeout=8, what='delegated worker turn')
    assert isinstance(routes[host.parent], mac.MacRoute)
    assert routes[worker] is mac.DENIED


@pytest.mark.parametrize('shared', [True, False])
def test_spectrum_line_is_not_the_sender(tmp_path, monkeypatch, shared):
    from gateway.platforms import _shared
    from plugins.platforms.photon import auth
    line = '+' + '1555' + '0000333'
    entry = dict(phone_number=PHONE, assigned_phone_number=line, user_id='operator', dashboard_project_id='project')
    monkeypatch.setattr(auth, '_load_auth', lambda: {'credential_pool': {'photon_user': [entry]}})
    monkeypatch.setattr(auth, 'load_dashboard_project_id', lambda: 'project')
    monkeypatch.setattr(_shared, 'get_scoped_secret', lambda key: PHONE if key == 'PHOTON_ALLOWED_USERS' else None)
    owner = SimpleNamespace(profile_id=str(tmp_path))
    pin = {'personal': mac._digest(PHONE, DM)}
    native = dict(source=dict(platform='photon', chat_type='dm', user_id=PHONE, chat_id=DM),
                  provenance=dict(platform='photon', transport_home=str(tmp_path), runtime_home=str(tmp_path)),
                  event=dict(message_id='m'))
    payload = {'native_text_v1': native}
    # Run only the checked-in normalizer, never the sidecar's network/bootstrap code.
    source = Path('plugins/platforms/photon/sidecar/index.mjs').read_text(encoding='utf-8-sig')
    start = source.index('async function normalizeEvent(')
    script = source[start:source.index('\n}', start)+2] + '''
    const normalizeContent = async content => content;
    const {line, dm, sender, now} = JSON.parse(process.argv[1]);
    const space = {id:dm, type:'dm', phone:line};
    const msg = {id:'m', sender:{id:sender}, direction:'inbound', platform:'iMessage', timestamp:now,
                 space, content:{type:'text'}};
    const cases = [msg, {...msg,direction:'outbound'}, {...msg,space:{...space,phone:'wrong'}},
                   {...msg,space:{...space,type:'group'}}, {...msg,space:{...space,id:'other'}}];
    console.log(JSON.stringify(await Promise.all(cases.map(m=>normalizeEvent(space,m)))));
    '''
    data = json.dumps(dict(line='shared' if shared else line, dm=DM, sender=PHONE, now=datetime.now(UTC).isoformat()))
    events = json.loads(subprocess.check_output(['node', '--input-type=module', '-e', script, data]))
    assert [e['directInbound'] for e in events] == [True, False, False, False, False]
    raw = events[0]
    assert mac._personal(owner, pin, payload, raw)
    for other in ('wrong', PHONE, 'SHARED', ''):
        assert not mac._personal(owner, pin, payload, dict(raw, space=dict(raw['space'], phone=other)))
    assert not mac._personal(owner, pin, payload, dict(raw, sender={'id': line}))
    assert not mac._personal(owner, pin, payload, dict(raw, directInbound=False))
    entry.pop('assigned_phone_number')
    assert not mac._personal(owner, pin, payload, raw)
    entry['assigned_phone_number'] = line
    entry['dashboard_project_id'] = 'unrelated'
    assert not mac._personal(owner, pin, payload, raw)
