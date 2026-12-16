"""Owner, capability and concurrency boundaries for the SSH Desktop path."""
import asyncio

import pytest

from gateway.orchestration.monitor import reconcile
from gateway.session_server_requests import ask_viewer, open_requests, resolve
from gateway.user_device_bridge import session_route
from tests.gateway.orchestration.test_threads import issue, rpc
from tests.waiting import async_wait_until

pytest_plugins = ('tests.gateway.orchestration.test_threads',)


def remote(host):
    bus = host.owner.transport
    bus.desktop_local = False
    bus.client_identity = {'kind': 'desktop', 'name': 'hermes-desktop'}
    bus.user_device = {'mode': 'ask', 'device_id': 'mac', 'connection_id': 'orgo'}
    return bus


def launch(title='Build report'):
    return dict(action='start', title=title, task='Review the build')


@pytest.mark.asyncio
async def test_ssh_owner_does_not_lend_device_or_sibling_access(host):
    bus = remote(host)
    catalog, first, denied = await issue(host, dict(action='catalog'), launch(), dict(launch(), profile='superserve'))
    assert [a['profile'] for a in catalog['agents']] == ['default']
    assert denied.get('error') and not host.target.sessions
    sid = first['session_id']
    auth = host.owner.authority
    await async_wait_until(lambda: sid in auth.executing, timeout=5, what='independent worker')
    assert host.parent not in auth.executing and session_route(auth, host.parent)
    assert session_route(auth, sid) is None
    assert not auth.sessions[sid].event_stream.fanout.transports()
    for client in (None, {'kind': 'webapp', 'name': 'hermes-webapp'}):
        bus.client_identity = client
        answer = await host.owner.dispatch({'id': 2, 'method': 'session.work_threads',
                                            'params': {'session_id': host.parent}})
        assert answer['error']['message'] == 'permission_denied'
    remote(host)
    host.owner.native_owner = False
    answer = await host.owner.dispatch({'id': 3, 'method': 'session.work_threads',
                                        'params': {'session_id': host.parent}})
    assert answer['error']['message'] == 'permission_denied'
    host.release.set()


@pytest.mark.asyncio
async def test_pending_request_waits_for_explicit_open(host):
    remote(host)
    (answer,) = await issue(host, launch())
    sid = answer['session_id']
    auth = host.owner.authority
    await async_wait_until(lambda: sid in auth.executing, timeout=5, what='running worker')
    stream = auth.sessions[sid].event_stream
    waiting = asyncio.create_task(asyncio.to_thread(ask_viewer, stream, sid, 'secret', {}, timeout=6))
    await async_wait_until(lambda: open_requests(stream, sid), timeout=3, what='pending request')
    await reconcile(auth)
    row, = (await rpc(host.owner, 'session.work_threads', session_id=host.parent))['threads']
    assert row['state'] == 'blocked' and not waiting.done()
    snapshot = await rpc(host.owner, 'session.resume', session_id=sid)
    request, = snapshot['open_requests']
    assert resolve({'id': request['id'], 'result': {'value': ''}}, transport=host.owner.transport)
    assert await waiting == ''
    assert session_route(auth, sid)
    host.release.set()


@pytest.mark.asyncio
async def test_ambiguous_or_contradictory_followups_are_not_dispatched(host):
    remote(host)
    a, b = await issue(host, launch('Build report'), launch('Build runner'))
    assert a['session_id'] != b['session_id']
    duplicate, vague, wrong, exact = await issue(
        host, launch(), dict(action='stop', title='Build'),
        dict(action='stop', session_id=a['session_id'], title='Build runner'),
        dict(action='status', title='Build report'), request='another')
    assert duplicate['existing'] and duplicate['session_id'] == a['session_id']
    assert vague['error'] == 'ambiguous_thread' and len(vague['threads']) == 2
    assert wrong.get('error') and exact['session_id'] == a['session_id']
    assert set(host.owner.authority.executing) == {a['session_id'], b['session_id']}
    host.release.set()


@pytest.mark.asyncio
async def test_rejected_admission_is_not_acknowledged_or_replayed_as_running(host, monkeypatch):
    from persistence.core.errors import AuthorityRefusal
    remote(host)
    auth = host.owner.authority
    submit = auth.submit

    async def reject(*args, **kwargs):
        if kwargs.get('background_work'):
            raise AuthorityRefusal('workspace_unavailable')
        return await submit(*args, **kwargs)

    monkeypatch.setattr(auth, 'submit', reject)
    refused, retry = await issue(host, launch(), launch())
    assert refused.get('error') == retry.get('error') == 'workspace_unavailable'
    await reconcile(auth)
    row, = (await rpc(host.owner, 'session.work_threads', session_id=host.parent))['threads']
    assert row['state'] == 'failed'
    assert not any(e[1] != host.parent for e in host.events)


@pytest.mark.asyncio
async def test_public_request_id_cannot_turn_a_regular_chat_into_a_worker(host):
    chat = await rpc(host.owner, 'session.create', request_id='ordinary', source='gui', title='Direct',
                     cwd=str(host.root), model='m', toolsets=[])
    sid = chat['session_id']
    await rpc(host.owner, 'prompt.submit', session_id=sid, submission_id='work-untrusted', text='hello')
    auth = host.owner.authority
    await async_wait_until(lambda: sid in auth.executing, timeout=5, what='normal chat')
    assert not auth.sessions[sid].event_stream.wait_for_inbox
    host.release.set()


@pytest.mark.asyncio
async def test_open_reveals_one_link_and_never_resubmits_or_attaches(host):
    remote(host)
    first, second = await issue(host, launch(), launch('Build runner'))
    sid = first['session_id']
    auth = host.owner.authority
    await async_wait_until(lambda: sid in auth.executing, timeout=5, what='running worker')
    before = auth.executing[sid]
    ambiguous, opened, denied = await issue(host, dict(action='open', title='Build'),
                                            dict(action='open', title='Build report'),
                                            dict(action='stop', session_id=second['session_id']), request='locate')
    assert ambiguous['ask_user'] and opened['session_id'] == sid
    assert denied.get('error') == 'ambiguous_thread'
    rows = (await rpc(host.owner, 'session.work_threads', session_id=host.parent))['threads']
    assert [r['session_id'] for r in rows if r.get('requested')] == [sid]
    assert auth.executing[sid] == before and second['session_id'] in auth.executing
    assert not auth.sessions[sid].event_stream.fanout.transports()
    host.release.set()


@pytest.mark.asyncio
async def test_stale_link_cannot_steer_a_later_direct_turn(host):
    remote(host)
    (first,) = await issue(host, launch())
    auth = host.owner.authority
    sid = first['session_id']
    await async_wait_until(lambda: sid in auth.executing, timeout=5, what='worker started')
    host.release.set()
    await async_wait_until(lambda: sid not in auth.executing, timeout=5, what='worker finished')
    host.release.clear()
    await rpc(host.owner, 'session.resume', session_id=sid)
    await rpc(host.owner, 'prompt.submit', session_id=sid, submission_id='direct', text='Unrelated question')
    await async_wait_until(lambda: sid in auth.executing, timeout=5, what='direct turn started')
    (answer,) = await issue(host, dict(action='steer', session_id=sid, task='Change the report'), request='later')
    assert answer.get('error') == 'stale_generation', answer
    host.release.set()


@pytest.mark.asyncio
async def test_steer_by_title_and_retry_by_id_transfer_only_once(host):
    from types import SimpleNamespace
    remote(host)
    (first,) = await issue(host, launch())
    auth = host.owner.authority
    sid = first['session_id']
    await async_wait_until(lambda: sid in auth.executing, timeout=5, what='worker started')
    inputs = []
    auth.adopted[sid] = (auth.executing[sid], SimpleNamespace(steer=lambda text: inputs.append(text) or True))
    cmd = dict(action='steer', task='Use blue')
    one, retry = await issue(host, dict(cmd, title='Build report'), dict(cmd, session_id=sid), request='repeat')
    assert one.get('steer') == 'transferred' and retry.get('existing') and len(inputs) == 1, (one, retry)
    host.release.set()


@pytest.mark.asyncio
async def test_missing_origin_is_not_a_delivery_receipt(host, monkeypatch):
    from gateway.orchestration import monitor
    from gateway.orchestration.ledger import ledger
    remote(host)
    (first,) = await issue(host, launch())
    auth = host.owner.authority
    sid = first['session_id']
    await async_wait_until(lambda: sid in auth.executing, timeout=5, what='worker started')
    book = ledger(auth)
    link, = await book.linked(host.parent, host.owner.actor.subject)
    await book.save(link, disposition='verified', milestone='Checked a fixture')
    monkeypatch.setattr(monitor, 'canonical', lambda *_: False)
    host.release.set()
    await async_wait_until(lambda: sid not in auth.executing, timeout=5, what='worker finished')
    await reconcile(auth)
    link, = await book.linked(host.parent, host.owner.actor.subject)
    assert not link.pending and not link.reported
