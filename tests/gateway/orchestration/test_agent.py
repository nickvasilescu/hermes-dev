"""A new task must not fall back to a sibling Hermes agent, even on a private connection."""
import json

import pytest

from gateway.orchestration.monitor import reconcile
from gateway.run_runtime import initialize_gateway_runtime
from gateway.runtime_ownership import process_ownership
from gateway.session_controls import AuthorityConnection
from persistence_assembly import close_stores_under
from tests.fakes.fake_llm_provider import FakeLLMServer, MODEL_ID, Text, ToolCall
from tests.gateway.orchestration.test_threads import DesktopTransport, rpc
from tests.gateway.test_session_authorities_multiplex import _reserve_homes, _runner
from tests.waiting import async_wait_until


def _configure(home, endpoint):
    model = dict(provider='custom', default=MODEL_ID, base_url=endpoint.base_url,
                 api_key='loopback-only', api_mode='chat_completions', context_length=128000)
    (home / 'config.yaml').write_text(json.dumps(dict(model=model, agent={'api_max_retries': 1},
                                                      platform_toolsets={'desktop': ['memory']})))


@pytest.mark.asyncio
async def test_real_native_turn_refuses_an_unconfigured_sibling(tmp_path, monkeypatch):
    root, homes = _reserve_homes(tmp_path, monkeypatch, names=('superserve',))
    process_ownership.reserve([home for _, home in homes])
    action = ToolCall('work_thread', dict(action='start', profile='superserve', title='Forecast',
                                         task='Estimate demand', workspace='local'))
    with FakeLLMServer([action, Text('Cannot start this task.')]) as primary, \
            FakeLLMServer([Text('Demand analysis complete.')]) as worker:
        _configure(root, primary)
        _configure(homes[1][1], worker)
        runner = _runner(root, homes)
        connection = None
        try:
            await initialize_gateway_runtime(runner)
            auth = runner.session_authority
            connection = AuthorityConnection(auth, DesktopTransport(), {'user_id': 'uid:desk', 'provider': 'local',
                                             'native_bootstrap': True, 'profile_scope': 'host'}, operator=True)
            parent = await rpc(connection, 'session.create', source='gui', title='Bot Chat', hidden=True,
                               follow_profile_config=True, request_id='test-real-chat')
            sid = parent['session_id']
            reply = await rpc(connection, 'prompt.submit', session_id=sid, submission_id='dispatch',
                              text='Have superserve prepare a forecast')
            await async_wait_until(lambda: auth.persistence.admissions.get(
                admission_id=reply['admission_id']).status == 'terminal', timeout=30, what='real agent response')
            assert primary.main_requests(), auth.persistence.admissions.get(admission_id=reply['admission_id']).outcome
            assert 'work_thread' in {t['function']['name'] for t in primary.main_requests()[0]['tools']}
            threads = (await rpc(connection, 'session.work_threads', session_id=sid))['threads']
            assert not threads
            await reconcile(auth)
            assert not worker.main_requests()
            assert 'profile_mismatch' in str(primary.main_requests()[-1]['messages'][-1])
            await async_wait_until(lambda: not auth.executing, timeout=15, what='parent idle')
        finally:
            if connection is not None:
                await connection.close()
            for auth in runner.session_authorities:
                auth._work_thread_task.cancel()
                auth._pr_watch_task.cancel()
            for _, home in homes:
                close_stores_under(home)
                process_ownership.release(home)
