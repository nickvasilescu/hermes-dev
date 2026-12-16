"""Exercise actual Desktop-scope tickets and session discovery across owner restarts."""
import json

import httpx
import pytest
from websockets.asyncio.client import connect

from tests.fakes.fake_llm_provider import FakeLLMServer, MODEL_ID, Text, ToolCall
from tests.fixtures.child_env import hermes_child_env
from tests.gateway.test_unified_gateway_native_live import (
    _CHILD_ENV_KEYS, ROOT, control, daemon, ok, planned_stop, rpc,
)
from tests.waiting import async_wait_until


def _desktop(home, desc):
    grant = control(home, 'session-ticket', {'profile_id': str(home.resolve()), 'scope': 'host',
                                             'instance_id': desc['instance_id'], 'purpose': 'interactive'})
    url = desc['api_origin'].replace('http:', 'ws:') + '/api/ws'
    return connect(url, subprotocols=['hermes-gateway-v1', 'hermes-gateway-ticket.' + grant['ticket']])


async def _sidebar(home, desc):
    grant = control(home, 'session-ticket', {'profile_id': str((home / 'profiles' / 'ops').resolve()),
                                             'instance_id': desc['instance_id'], 'purpose': 'native-http'})
    async with httpx.AsyncClient(base_url=desc['api_origin'], trust_env=False, timeout=30) as client:
        response = await client.get('/api/profiles/sessions/sidebar', params={'recents_profile': 'ops'},
                                    headers={'X-Hermes-Gateway-Ticket': grant['ticket']})
    response.raise_for_status()
    return response.json()['recents']['sessions']


def _configure(home, endpoint):
    home.mkdir(parents=True, mode=0o700)
    model = dict(provider='custom', default=MODEL_ID, base_url=endpoint.base_url,
                 api_key='loopback-only', api_mode='chat_completions', context_length=128000)
    config = {'model': model, 'gateway': {'multiplex_profiles': True}, 'platform_toolsets': {'desktop': ['memory']},
              'auxiliary': {'title_generation': {'enabled': False}}}
    (home / 'config.yaml').write_text(json.dumps(config), encoding='utf-8')


@pytest.mark.spawns_gateway_lookalike
@pytest.mark.asyncio
async def test_desktop_discovers_worker_and_resumes_same_result_after_reboot(tmp_path):
    home, user = tmp_path / 'state', tmp_path / 'user'
    user.mkdir()
    # An existing explicitly named GUI conversation is not migrated or replayed.
    arguments = dict(action='continue', profile='ops', task='Review build')
    action = ToolCall('work_thread', arguments)
    with FakeLLMServer([action, Text('Sent.'), Text('The build passed.')]) as primary, \
            FakeLLMServer([Text('The build passed all checks.')]) as worker:
        _configure(home, primary)
        _configure(home / 'profiles' / 'ops', worker)
        env = hermes_child_env(_CHILD_ENV_KEYS, HOME=str(user), USERPROFILE=str(user), HERMES_HOME=str(home),
                               PYTHONPATH=str(ROOT), OPENAI_API_KEY='loopback-only', OPENAI_BASE_URL=primary.base_url)
        with daemon(home, env, 'first.log') as (proc, desc, _):
            async with _desktop(home, desc) as ws:
                await ok(ws, 'client.capabilities', desktop_local=True)
                chat = await ok(ws, 'session.create', source='gui', title='Bot Chat', hidden=True,
                                follow_profile_config=True, request_id='first-open', profile='default')
                parent = dict(profile='default', session_id=chat['session_id'])
                existing = await ok(ws, 'session.create', source='gui', title='Build report',
                                    follow_profile_config=True, request_id='old', profile='ops')
                arguments['session_id'] = existing['session_id']
                await ok(ws, 'prompt.submit', **parent, submission_id='ask', text='Continue the Build report')
                await async_wait_until(lambda: len(primary.main_requests()) >= 2, timeout=45, what='dispatch response')
                threads = (await ok(ws, 'session.work_threads', **parent))['threads']
                assert len(threads) == 1 and threads[0]['profile'] == 'ops', threads
                sid = threads[0]['session_id']
                await async_wait_until(lambda: len(primary.main_requests()) >= 3, timeout=45, what='automatic report')
                assert 'The build passed all checks.' in str(primary.main_requests()[2]['messages'][-1])
                rows = await _sidebar(home, desc)
                assert [(r['profile'], r['title']) for r in rows if r['id'] == sid] == [('ops', 'Build report')]
                preview = next(r['preview'] for r in rows if r['id'] == sid)
                assert preview == 'Review build'
                assert 'Delegated from' in str(worker.main_requests()[0]['messages'][-1])
            assert planned_stop(home, proc, desc) == 0
        with daemon(home, env, 'second.log') as (proc, desc, _):
            async with _desktop(home, desc) as ws:
                denied = await rpc(ws, 'session.work_threads', **parent)
                assert denied['error']['message'] == 'permission_denied'
                await ok(ws, 'client.capabilities', desktop_local=True)
                threads = (await ok(ws, 'session.work_threads', **parent))['threads']
                assert [(t['session_id'], t['state']) for t in threads] == [(sid, 'completed')]
                history = await ok(ws, 'session.resume', session_id=sid, profile='ops')
                assert 'The build passed all checks.' in str(history['messages'])
                assert len(worker.main_requests()) == 1
            assert planned_stop(home, proc, desc) == 0


@pytest.mark.spawns_gateway_lookalike
@pytest.mark.asyncio
async def test_ssh_desktop_concurrent_chat_progress_and_non_interrupting_result(tmp_path):
    import threading

    home, user = tmp_path / 'state', tmp_path / 'user'
    user.mkdir()
    release, entered = threading.Event(), threading.Event()
    client = {'kind': 'desktop', 'name': 'hermes-desktop'}

    def respond(req):
        messages = req['body']['messages']
        last = messages[-1]
        if 'Delegated from' in str(messages):
            if last['role'] != 'tool':
                return ToolCall('work_update', dict(kind='progress', summary='Checked the fixture'))
            if not entered.is_set():
                entered.set()
                release.wait(timeout=45)
                return ToolCall('work_update', dict(kind='verified', summary='Build passed', evidence='2 tests passed'))
            return Text('Build passed, 2 tests passed.')
        if last['role'] == 'tool':
            return Text('Build report')
        if 'quick check' in str(last):
            return Text('Still here.')
        return ToolCall('work_thread', dict(action='continue', session_id=existing['session_id'], task='Review build'))

    with FakeLLMServer(respond) as provider:
        _configure(home, provider)
        env = hermes_child_env(_CHILD_ENV_KEYS, HOME=str(user), USERPROFILE=str(user), HERMES_HOME=str(home),
                               PYTHONPATH=str(ROOT), OPENAI_API_KEY='loopback-only', OPENAI_BASE_URL=provider.base_url)
        with daemon(home, env, 'first.log') as (proc, desc, _):
            async with _desktop(home, desc) as ws:
                await ok(ws, 'client.capabilities', client=client)
                chat = await ok(ws, 'session.create', source='gui', title='Bot Chat', hidden=True,
                                follow_profile_config=True, request_id='main', profile='default')
                parent = dict(profile='default', session_id=chat['session_id'])
                existing = await ok(ws, 'session.create', source='gui', title='Build report',
                                    follow_profile_config=True, request_id='old', profile='default')
                await ok(ws, 'prompt.submit', **parent, submission_id='build', text='Continue the Build report')
                try:
                    await async_wait_until(entered.is_set, timeout=30, what='worker posted progress')
                    rows = (await ok(ws, 'session.work_threads', **parent))['threads']
                    assert len(rows) == 1 and rows[0]['summary'] == 'Checked the fixture', rows
                    sid = rows[0]['session_id']
                    assert sid != parent['session_id']
                    await ok(ws, 'prompt.submit', **parent, submission_id='quick', text='quick check')

                    async def answered():
                        return 'Still here.' in str((await ok(ws, 'session.resume', **parent))['messages'])

                    await async_wait_until(answered, timeout=10, interval=0.1, what='main answered while worker held')
                    assert 'work_thread' not in {t['function']['name'] for req in provider.main_requests()
                                                 if 'Delegated from' in str(req['messages']) for t in req['tools']}
                finally:
                    release.set()
            async with _desktop(home, desc) as ws:
                await ok(ws, 'client.capabilities', client=client)

                async def reported():
                    result, = (await ok(ws, 'session.work_threads', **parent))['threads']
                    return result if result.get('reported') else None

                row = await async_wait_until(reported, timeout=20, interval=0.2, what='durable result note')
                assert row['verified'] and row['state'] == 'completed' and '2 tests passed' in row['summary']
                count = len(provider.main_requests())
            assert planned_stop(home, proc, desc) == 0
        with daemon(home, env, 'second.log') as (proc, desc, _):
            async with _desktop(home, desc) as ws:
                await ok(ws, 'client.capabilities', client=client)
                assert (await ok(ws, 'session.work_threads', **parent))['threads'] == [row]
                history = (await ok(ws, 'session.resume', **parent))['messages']
                note, = [msg for msg in history if '2 tests passed' in str(msg)]
                assert note.get('display_kind') == 'async_delegation_complete', note
                assert 'Build report' in note['display_metadata']['display_text']
                assert len(provider.main_requests()) == count
            assert planned_stop(home, proc, desc) == 0
