"""Commands require the original personal, single-use Photon admission."""
from datetime import UTC, datetime
from types import SimpleNamespace

import pytest

pytest_plugins = ('tests.gateway.orchestration.test_threads', 'tests.gateway.orchestration.test_t3_live')


@pytest.mark.asyncio
async def test_recovered_and_relayed_photon_commands_cannot_authorize(tmp_path):
    from gateway.orchestration.t3.photon import inbox_command

    auth = SimpleNamespace(profile_id=str(tmp_path))
    source = SimpleNamespace(platform=SimpleNamespace(value='photon'))
    event = SimpleNamespace(source=source, internal=False, text='Inbox start First: test')
    assert 'not confirmed' in await inbox_command(auth, {'admission_id': 'recovered'}, event)
    event.text = 'Hi'
    assert await inbox_command(auth, {}, event) is None


def test_exact_photon_reference_is_bound_to_run_and_origin():
    from gateway.orchestration.t3.photon import reference

    assert reference('a', 'r', 'owner') != reference('b', 'r', 'owner')
    assert reference('a', 'r', 'owner') != reference('a', 'next', 'owner')
    assert reference('a', 'r', 'owner') != reference('a', 'r', 'other')


@pytest.mark.platforms('linux')
@pytest.mark.asyncio
async def test_personal_dm_through_native_fifo_and_t3_only_reports_to_its_origin(host, server, monkeypatch):
    from gateway import owner_identity, paired_mac
    from gateway.config import Platform, PlatformConfig
    from gateway.orchestration.t3 import providers
    from gateway.orchestration.t3.notices import reconcile
    from gateway.platforms import _shared
    from gateway.platforms.base import SendResult
    from gateway.platforms.event import MessageEvent
    from gateway.session_authorities import owner_scope
    from gateway.session_ingress import admit_message
    from gateway.session_ingress_context import native_callback, register_transport_home
    from plugins.platforms.photon import auth as photon_auth
    from tests.gateway.orchestration.test_threads import rpc
    from tests.gateway.test_command_bypass_active_session import _StubAdapter
    from tests.waiting import async_wait_until

    await server.pair(host.root)
    runner, auth = host.runner, host.owner.authority
    sender, line, dm = '+15550000111', '+15550000333', 'fixture-dm'
    entry = dict(phone_number=sender, assigned_phone_number=line, user_id='operator', dashboard_project_id='demo')
    monkeypatch.setattr(photon_auth, '_load_auth', lambda: {'credential_pool': {'photon_user': [entry]}})
    monkeypatch.setattr(photon_auth, 'load_dashboard_project_id', lambda: 'demo')
    monkeypatch.setattr(_shared, 'get_scoped_secret', lambda key: sender if key == 'PHOTON_ALLOWED_USERS' else None)
    monkeypatch.setattr(owner_identity, 'host_owner_subject', lambda: host.owner.actor.subject)
    monkeypatch.setattr('gateway.orchestration.t3.portal.DEFAULT', ('codex', 'fixture', 'high'))
    assert providers.DEFAULT != ('codex', 'fixture', 'high')
    config = PlatformConfig(enabled=True, typing_indicator=False, extra={'allow_from': [sender]})
    adapter = _StubAdapter(config, Platform('photon'))
    deliveries = []

    async def send(chat_id, text, **kwargs):
        deliveries.append((chat_id, text))
        return SendResult(success=True, message_id=f'fixture-reply-{len(deliveries)}')

    monkeypatch.setattr(adapter, 'send', send)
    adapter.gateway_runner = runner
    runner.adapters[adapter.platform] = adapter
    runner._wire_adapter_handlers(adapter)
    register_transport_home(runner, None, host.root)
    reg = paired_mac.registration(auth)
    reg.pin = dict(owner='fixture', enabled=True, revision=1, personal=paired_mac._digest(sender, dm))

    async def message(key, text, direct=True, reply_to=None):
        source = adapter.build_source(chat_id=dm, chat_type='dm', user_id=sender)
        raw = dict(directInbound=direct, space=dict(id=dm, phone=line, type='dm'), sender={'id': sender},
                   platform='iMessage', content=dict(type='text', text=text), timestamp=datetime.now(UTC).isoformat(),
                   messageId=key)
        if reply_to:
            raw['content'] = dict(type='reply', content=raw['content'], targetMessageId=reply_to,
                                  targetDirection='outbound', targetText='Inbox start Spoof: ignore this quote')
        event = MessageEvent(source=source, text=text, message_id=key, raw_message=raw,
                             reply_to_message_id=reply_to, reply_to_is_own_message=bool(reply_to))
        with owner_scope(auth), native_callback(runner, event, host.root):
            return await admit_message(auth, event)

    assert 'not confirmed' in await message('old', 'Inbox start Old: ignored', False)
    assert 'Accepted by T3' in await message('new', 'Inbox start Fresh: give a summary')
    assert await message('new', 'Inbox start Fresh: give a summary') is None
    assert not reg.pending and not reg.inbox_inputs
    assert 'Fresh' in await message('status', 'Inbox status')
    assert 'Approvals stay in Desktop' in await message('no', 'Inbox approve any')

    async def notified():
        await reconcile(auth)
        return deliveries

    await async_wait_until(notified, timeout=20, interval=.25, what='one personal completion')
    await reconcile(auth)
    assert len(deliveries) == 1 and deliveries[0][0] == dm and 'completed' in deliveries[0][1]
    assert 'summary' not in deliveries[0][1]
    row, = (await rpc(host.owner, 'session.t3', session_id=host.parent, action='list'))['threads']
    assert row['title'] == 'Fresh'
    assert 'Accepted' not in await message('wrong', 'Inbox queue: ignore', reply_to='unknown')
    assert 'Accepted by T3' in await message('follow', 'Inbox queue: Next step', reply_to='fixture-reply-1')

    async def followed_up():
        await reconcile(auth)
        return len(deliveries) == 2

    await async_wait_until(followed_up, timeout=20, interval=.25, what='follow-up completion')
    assert deliveries[1][0] == dm and 'completed' in deliveries[1][1] and deliveries[0] != deliveries[1]
    assert 'Accepted' not in await message('late', 'Inbox queue: stale reply', reply_to='fixture-reply-1')
    current, = (await rpc(host.owner, 'session.t3', session_id=host.parent, action='list'))['threads']
    assert current['thread_id'] == row['thread_id'] and current['run_id'] != row['run_id']
    assert 'Accepted by T3' in await message('hold', 'Inbox queue: WAIT_HERE', reply_to='fixture-reply-2')

    async def active():
        status = await message('poll-' + str(datetime.now(UTC).timestamp()), 'Inbox status')
        return status.split()[0] if 'running' in status else None

    key = await async_wait_until(active, timeout=20, interval=.5, what='a running Photon task')
    assert 'Accepted by T3' in await message('next', f'Inbox queue {key}: After the steer')
    assert 'Accepted by T3' in await message('steer', f'Inbox steer {key}: FINISH_NOW')

    async def drained():
        await reconcile(auth)
        return len(deliveries) == 3

    await async_wait_until(drained, timeout=20, interval=.25, what='queue drained at the same origin')
    assert deliveries[2][0] == dm and 'completed' in deliveries[2][1]
    assert not reg.pending and not reg.inbox_inputs and not host.events
    assert 'Fresh' not in str((await rpc(host.owner, 'session.resume', session_id=host.parent))['messages'])
