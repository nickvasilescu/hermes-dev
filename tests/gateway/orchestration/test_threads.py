"""Native Bot Chat → independent owner FIFO → durable, deduplicated parent wake."""
import asyncio
import json
from types import SimpleNamespace

import pytest
import pytest_asyncio

from agent.inline_tool_executors import INLINE_TOOL_EXECUTORS, InlineToolContext
from gateway.run_runtime import STOP_TAIL_RESERVE_SECONDS, initialize_gateway_runtime, settle_gateway_runtime
from gateway.runtime_ownership import process_ownership
from gateway.session_authorities import active_authority, owner_scope
from gateway.session_controls import AuthorityConnection
from gateway.session_persistence import authority_persistence
from hermes_cli import projects_db
from persistence_assembly import close_stores_under
from tests.gateway.test_session_authorities_multiplex import _reserve_homes, _runner
from tests.gateway.test_sibling_server_request_response import _Transport
from tests.waiting import async_wait_until


class DesktopTransport(_Transport):
    desktop_local = True


async def rpc(owner, method, **params):
    result = await owner.dispatch({'id': 1, 'method': method, 'params': params})
    assert 'result' in result, result
    return result['result']


@pytest.fixture
def parent_seed():
    return None


@pytest_asyncio.fixture
async def host(tmp_path, monkeypatch, parent_seed):
    root, homes = _reserve_homes(tmp_path, monkeypatch, names=('superserve',))
    if parent_seed:
        (parent_seed[0] / 'state.db').rename(root / 'state.db')
    process_ownership.reserve([home for _, home in homes])
    runner = _runner(root, homes)
    connections = []
    done = asyncio.Event()
    events, calls = [], []
    state = SimpleNamespace(root=root, runner=runner, events=events, calls=calls, release=done)

    async def handle(event):
        auth = active_authority(runner)
        sid = event.source.chat_id
        events.append((auth.profile_id, sid, event.text))
        if sid == state.parent and event.text == 'Please delegate':
            from gateway import local_desktop_ui
            from tools.work_threads import inject
            agent = SimpleNamespace(_session_title_hint='Bot Chat', tools=[], valid_tool_names=set())
            turn = SimpleNamespace(_approval_owner=(auth, sid, auth.executing[sid]),
                                   _ctx=SimpleNamespace(session_id=sid), _publish_execution=lambda *a: True)
            token = local_desktop_ui.wire(turn, agent)
            try:
                inject(agent, agent.tools, agent.valid_tool_names)
                assert 'work_thread' in agent.valid_tool_names
                for args in state.requests:
                    if state.seed_legacy and args['action'] in ('catalog', 'start'):
                        from tests.gateway.orchestration.legacy import seed
                        calls.append(await seed(state.owner, sid, args))
                        continue
                    answer = await asyncio.to_thread(INLINE_TOOL_EXECUTORS['work_thread'], agent, args,
                                                     InlineToolContext(sid, 'call-' + str(len(calls))))
                    calls.append(json.loads(answer))
            except Exception as exc:
                calls.append({'exception': repr(exc)})
            finally:
                local_desktop_ui.release(token)
        elif sid != state.parent:
            await done.wait()
            if event.internal:
                return 'All experiments completed.'
            return 'Worker has finished the report.'
        return 'ok'

    def connect(scope='host', *, relayed=False):
        auth = runner.session_authority
        transport = DesktopTransport()
        conn = AuthorityConnection(auth, transport, {'user_id': 'uid:desk', 'provider': 'local',
                                   'native_bootstrap': True, 'profile_scope': scope, 'relayed_login': relayed}, operator=True)
        connections.append(conn)
        return conn

    try:
        await initialize_gateway_runtime(runner)
        runner._handle_message = handle
        state.connect = connect
        state.owner = connect()
        state.target = runner.session_authorities.for_home(homes[1][1])
        with owner_scope(state.target), projects_db.connect_closing() as db:
            state.project = projects_db.create_project(db, name='Demo', primary_path=str(tmp_path))
        if parent_seed:
            state.parent = parent_seed[1]
        else:
            chat = await rpc(state.owner, 'session.create', request_id='parent', source='gui', title='Bot Chat',
                             hidden=True, cwd=str(tmp_path), model='m', toolsets=[])
            state.parent = chat['session_id']
        yield state
    finally:
        done.set()
        for auth in runner.session_authorities:
            for task in (getattr(auth, '_pr_watch_task', None), getattr(auth, '_work_thread_task', None)):
                if task is not None:
                    task.cancel()
            await asyncio.gather(*(s.task for s in list(auth.sessions.values()) if s.task), return_exceptions=True)
        for conn in connections:
            await conn.close()
        for _, home in homes:
            close_stores_under(home)
            process_ownership.release(home)


async def issue(host, *requests, request='turn'):
    """Seed pre-T3 receipts, then drive real legacy controls against those conversations."""
    return await issue_live(host, *requests, request=request, seed_legacy=True)


async def issue_live(host, *requests, request='turn', seed_legacy=False):
    host.seed_legacy = seed_legacy
    host.requests = requests
    host.calls.clear()
    ack = await rpc(host.owner, 'prompt.submit', session_id=host.parent, submission_id=request, text='Please delegate')
    db = authority_persistence(host.owner.authority)
    await async_wait_until(lambda: db.admissions.get(admission_id=ack['admission_id']).status == 'terminal',
                           timeout=12, what='the parent answered while a worker could still be running')
    assert len(host.calls) == len(requests) and 'exception' not in host.calls[0], host.calls
    return host.calls


def start(host, **args):
    return {**dict(action='start', profile='superserve', title='Prepare report', task='Review the rollout',
                   project=host.project, workspace='local'), **args}


@pytest.mark.asyncio
async def test_cross_profile_thread_is_independent_and_reports_once_after_recovery(host):
    catalog, reply, repeat = await issue(host, dict(action='catalog'), start(host), start(host))
    assert {a['profile'] for a in catalog['agents']} == {'default', 'superserve'}
    assert 'session_id' in reply, reply
    sid = reply['session_id']
    assert sid != host.parent and repeat['session_id'] == sid
    db = authority_persistence(host.target)
    assert db.sessions.get(sid).title == 'Prepare report'
    assert not db.sessions.get(sid).hidden and db.sessions.get_by_title('Bot Chat') is None
    await async_wait_until(lambda: any(e[1] == sid for e in host.events), timeout=5, what='worker running')
    assert [e[0] for e in host.events if e[1] == sid] == [host.target.profile_id]
    assert (await rpc(host.owner, 'session.work_threads', session_id=host.parent))['threads'][0]['session_id'] == sid
    host.release.set()
    await async_wait_until(lambda: sid not in host.target.executing, timeout=5, what='child settled')
    from gateway.orchestration.monitor import reconcile
    del host.owner.authority._work_thread_ledger
    for _ in range(2):
        await reconcile(host.owner.authority)
    await async_wait_until(lambda: len(host.events) >= 3, timeout=5, what='wake delivery')
    reports = [text for _, key, text in host.events if key == host.parent and 'Worker has finished' in text]
    assert len(reports) == 1
    assert (await rpc(host.owner, 'session.work_threads', session_id=host.parent))['threads'][0]['state'] == 'completed'


@pytest.mark.asyncio
async def test_never_borrow_another_profile_or_fall_back_from_cloud(host):
    host.owner = host.connect('profile')
    await rpc(host.owner, 'session.resume', session_id=host.parent)
    (refused,) = await issue(host, start(host))
    assert 'error' in refused
    host.owner = host.connect()
    await rpc(host.owner, 'session.resume', session_id=host.parent)
    replies = await issue(host, start(host, workspace='cloud'), start(host, project='/'),
                          start(host, profile='missing'), dict(action='stop', session_id=host.parent), request='more')
    assert all('error' in r for r in replies), replies
    assert not host.target.sessions
    host.owner.transport.desktop_local = False
    response = await host.owner.dispatch({'id': 2, 'method': 'session.work_threads', 'params': {'session_id': host.parent}})
    assert response['error']['message'] == 'permission_denied'


@pytest.mark.asyncio
async def test_pollers_finish_on_shutdown_instead_of_outliving_the_store(host):
    host.runner._draining = True
    await settle_gateway_runtime(host.runner, budget=STOP_TAIL_RESERVE_SECONDS + 2)
    for auth in host.runner.session_authorities:
        assert auth._work_thread_task.done() and auth._pr_watch_task.done()


@pytest.mark.asyncio
async def test_dashboard_relay_is_not_the_native_desktop_even_with_a_desktop_declaration(host):
    relay = host.connect(relayed=True)
    response = await relay.dispatch({'id': 3, 'method': 'session.work_threads', 'params': {'session_id': host.parent}})
    assert response.get('error', {}).get('message') == 'permission_denied'


@pytest.mark.asyncio
async def test_nested_experiments_do_not_report_the_coordinator_ack_as_completion(host, monkeypatch):
    from gateway.config import Platform
    from gateway.orchestration.monitor import reconcile
    from gateway.session_automation import admit_route_wake
    from gateway.session_local_recovery import local_adapter_map
    (started,) = await issue(host, start(host))
    sid = started['session_id']
    await async_wait_until(lambda: sid in host.target.executing, timeout=5, what='experiment started')
    live = host.target.sessions[sid]
    monkeypatch.setattr('agent.subagents.background.has_live_for_session', lambda **kw: kw['parent_session_id'] == sid)
    host.release.set()
    await async_wait_until(lambda: not live.task or live.task.done(), timeout=5, what='first worker turn')
    await reconcile(host.owner.authority)
    row, = (await rpc(host.owner, 'session.work_threads', session_id=host.parent))['threads']
    assert row['state'] == 'running'
    with owner_scope(host.target):
        adapter = local_adapter_map(host.target)[Platform.LOCAL]
        assert await admit_route_wake(host.runner, adapter, live.source, 'Experiment results', 'async_delegation')
    await async_wait_until(lambda: not live.task or live.task.done(), timeout=5, what='experiment report')
    monkeypatch.setattr('agent.subagents.background.has_live_for_session', lambda **kw: False)
    await reconcile(host.owner.authority)
    await async_wait_until(lambda: any('All experiments completed.' in e[2] for e in host.events),
                           timeout=5, what='final result delivered to parent')