"""Harness selection is a control on one conversation, never a change to the profile."""

from dataclasses import replace

import pytest

from agent.pi import mode
from gateway.config import GatewayConfig, Platform, PlatformConfig
from gateway.platforms.event import MessageEvent
from gateway.run import GatewayRunner
from gateway.session import SessionSource
from gateway.session_authority import initialize_session_authority
from gateway.session_controls import AuthorityConnection
from hermes_constants import get_hermes_home


@pytest.mark.asyncio
async def test_desktop_harness_command_controls_the_current_agent_session(tmp_path, monkeypatch):
    home = get_hermes_home()
    runner = GatewayRunner(GatewayConfig())
    authority = await initialize_session_authority(runner, profile_id=str(home), instance_id='test')
    owner = AuthorityConnection(authority, object(), {'user_id': 'human'})

    async def call(method, **params):
        reply = await owner.dispatch({'id': 1, 'method': method, 'params': params})
        assert 'result' in reply, reply
        return reply['result']

    async def command(sid, text):
        result = await call('slash.exec', session_id=sid, command=text)
        assert result['type'] == 'exec'
        return result['output']

    try:
        chat = await call('session.create', request_id='a', source='gui', cwd=str(tmp_path),
                          provider='openai-codex', model='gpt-5.4')
        sid = chat['session_id']
        reset = await call('session.mutate', session_id=sid, request_id='reset', expected_revision=0,
                           expected_generation=0, operation='reset', payload={})
        assert reset['target_session_id'] != sid
        assert (await command(sid, '/pi status')).startswith('Harness: Hermes')
        monkeypatch.setattr(mode, 'pi_unavailable_reason', lambda: 'Sign in first')
        assert 'Sign in first' in await command(sid, '/pi')
        monkeypatch.setattr(mode, 'pi_unavailable_reason', lambda: '')
        other = await call('session.create', request_id='b', source='gui', cwd=str(tmp_path),
                           provider='anthropic', model='claude-sonnet-4-5')
        assert 'openai-codex' in await command(other['session_id'], '/pi')
        assert 'Usage:' in await command(sid, '/pi --global')
        assert (await command(sid, '/pi status')).startswith('Harness: Hermes')
        reply = await command(sid, '/pi')
        assert reply.startswith('Harness: Pi') and 'openai-codex' in reply
        # The turn reads its physical session ID from the routing entry, not the viewer handle.
        entry = runner.session_store.lookup_by_session_key(authority.sessions[sid].route)
        assert entry is not None and entry.session_id == reset['target_session_id']
        assert mode.get_mode(sid) == 'hermes'
        assert mode.get_mode(entry.session_id) == 'pi'
        assert (await command(other['session_id'], '/pi status')).startswith('Harness: Hermes')
        assert 'Usage:' in await command(sid, '/hermes --global')
        assert (await command(sid, '/pi status')).startswith('Harness: Pi')
        handle = authority._handle
        with monkeypatch.context() as busy:
            busy.setattr(authority, '_handle', lambda ref: replace(handle(ref), execution_state='running'))
            assert not (await command(sid, '/hermes')).startswith('Harness:')
            assert (await command(sid, '/pi status')).startswith('Harness: Pi')
        assert (await command(sid, '/hermes')).startswith('Harness: Hermes')
        assert mode.get_mode(entry.session_id) == 'hermes'
        operator = AuthorityConnection(authority, object(), {'user_id': 'other'}, operator=True)
        try:
            result = await operator.dispatch({'id': 2, 'method': 'slash.exec',
                                              'params': {'session_id': sid, 'command': '/pi'}})
            assert result.get('error', {}).get('message') == 'permission_denied', result
        finally:
            await operator.close()
    finally:
        await owner.close()


@pytest.mark.asyncio
async def test_messaging_harness_is_only_for_authorized_private_admins(monkeypatch):
    from gateway import run

    monkeypatch.setenv('TELEGRAM_ALLOWED_USERS', '1,2')
    monkeypatch.setattr(mode, 'pi_unavailable_reason', lambda: '')
    monkeypatch.setattr(run, '_load_gateway_config', lambda: {'model': {'provider': 'openai-codex'}})
    runner = GatewayRunner(GatewayConfig())
    source = SessionSource(platform=Platform.TELEGRAM, chat_id='1', user_id='1')

    async def send(sender, text):
        event = MessageEvent(text=text, source=sender)
        handled, reply = await runner._hm_dispatch_canonical_command(
            event, sender, runner._session_key_for_source(sender), event.get_command())
        assert handled
        return reply

    assert not (await send(source, '/pi')).startswith('Harness:')  # no explicit admin
    runner.config.platforms[Platform.TELEGRAM] = PlatformConfig(extra={
        'allow_admin_from': ['1', '3'], 'user_allowed_commands': ['pi', 'hermes'], 'group_allow_admin_from': ['1']})
    assert (await send(source, '/pi')).startswith('Harness: Pi')
    entry = runner.session_store.lookup_by_session_key(runner._session_key_for_source(source))
    assert entry is not None and mode.get_mode(entry.session_id) == 'pi'
    for sender in [replace(source, user_id='2'), replace(source, user_id='3'), replace(source, shared_session=True),
                   replace(source, chat_type='group'), replace(source, is_bot=True)]:
        assert not (await send(sender, '/hermes')).startswith('Harness:')
        assert not (await send(sender, '/pi status')).startswith('Harness:')
    # A turn can claim the session after the idle dispatcher selected its handler.
    state = runner._session_state(entry.session_key)
    state.turn.agent = object()
    assert not (await send(source, '/hermes')).startswith('Harness:')
    assert (await send(source, '/pi status')).startswith('Harness: Pi')
    state.turn.agent = None
    assert (await send(source, '/hermes')).startswith('Harness: Hermes')
    assert mode.get_mode(entry.session_id) == 'hermes'
