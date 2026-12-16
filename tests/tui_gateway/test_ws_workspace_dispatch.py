"""A sandbox operation must not block another chat on the same Desktop socket."""
import asyncio
import threading
from functools import partial
from types import SimpleNamespace

import pytest
import pytest_asyncio

from gateway.session_runtime_workers import mutation_tasks
from hermes_constants import get_hermes_home
from tests.gateway.test_local_resume_compression_child import _compress
from tests.gateway.workspace.test_routing import launch
from tui_gateway import server, ws

pytest_plugins = ('tests.gateway.workspace.test_routing', 'tests.gateway.test_sibling_attach_while_profile_starting')
pytestmark = pytest.mark.asyncio


def _send(sock, rid, method, **params):
    sock.inbound.put_nowait(dict(jsonrpc='2.0', id=rid, method=method, params=params))


@pytest_asyncio.fixture
async def chats(rig, sandbox, monkeypatch):
    """Real host-scoped handle_ws and owner stores, with only the provider's pause held."""
    loop = asyncio.get_running_loop()
    started, release = asyncio.Event(), threading.Event()
    pause = sandbox.desktop_pause
    homes = []

    def slow_pause(key):
        homes.append(get_hermes_home())
        loop.call_soon_threadsafe(started.set)
        assert release.wait(15)
        return pause(key)

    monkeypatch.setattr(server, 'begin_local_desktop_boot', lambda: None)
    monkeypatch.setattr(sandbox, 'desktop_pause', slow_pause)
    sock = await rig.connect()
    authority = rig.runner.session_authorities.for_home(rig.alpha)
    send = partial(_send, sock)

    async def wait_for_pause():
        await asyncio.wait_for(started.wait(), 5)
        assert homes == [rig.alpha.resolve()]

    # Cold profile setup uses the shared socket fixture's startup budget. Only
    # the replies racing the blocked pause below must beat its release deadline.
    send('hello', 'client.capabilities', desktop_local=True)
    assert 'result' in await sock.reply('hello')
    send('cloud', 'session.create', profile='alpha', **launch(sandbox))
    created = await sock.reply('cloud')
    assert 'result' in created, created
    sid = created['result']['session_id']
    rig.create(sock, 'alpha', 'local')
    local = (await sock.reply('local'))['result']['session_id']
    try:
        yield SimpleNamespace(sock=sock, send=send, release=release, authority=authority, sid=sid,
                              local=local, wait_for_pause=wait_for_pause)
    finally:
        release.set()
        await asyncio.gather(*mutation_tasks(authority))


@pytest_asyncio.fixture
async def paused(chats):
    chats.send(1, 'session.workspace', profile='alpha', session_id=chats.sid, action='pause')
    await chats.wait_for_pause()
    return chats


async def test_workspace_pause_orders_only_its_own_chat(paused):
    sock = paused.sock
    paused.send(2, 'session.info', profile='alpha', session_id=paused.sid)
    paused.send(3, 'session.info', profile='alpha', session_id=paused.local)
    assert 'result' in await sock.reply(3, timeout=5)
    # Identical session ids in two profiles are not the same chat or the same FIFO.
    paused.send(4, 'session.info', session_id=paused.sid)
    assert (await sock.reply(4, timeout=5))['error']['data']['reason'] == 'not_found'
    assert 1 not in sock.replies and 2 not in sock.replies
    paused.release.set()
    assert 'result' in await sock.reply(2, timeout=5)
    assert sock.replies[1]['result']['status'] == 'paused'
    assert sock.order[-4:] == [3, 4, 1, 2]


async def test_resume_aliases_queue_with_the_workspace_owner(chats):
    store = chats.authority.persistence
    tip = 'compressed-tip'
    _compress(store, chats.sid, tip, store.sessions.get(chats.sid).source)
    store.sessions.set_title(tip, 'Cloud session')
    chats.send(1, 'session.workspace', profile='alpha', session_id=chats.sid, action='pause')
    await chats.wait_for_pause()
    chats.send(2, 'session.resume', profile='alpha', title=tip)
    chats.send(3, 'session.resume', profile='alpha', title='Cloud session')
    chats.send(4, 'session.resume', profile='alpha', session_id=chats.sid[:22])
    chats.send(5, 'session.info', profile='alpha', session_id=chats.local)
    assert 'result' in await chats.sock.reply(5, timeout=5)
    assert not {1, 2, 3, 4}.intersection(chats.sock.replies)
    chats.release.set()
    assert 'result' in await chats.sock.reply(4, timeout=5)
    assert chats.sock.order[-5:] == [5, 1, 2, 3, 4]
    for rid in (2, 3, 4):
        assert chats.sock.replies[rid]['result']['session_id'] == chats.sid


@pytest.mark.parametrize('segment,operation,payload', [
    ('reset', 'rename', {'title': 'Renamed'}),
    ('compression', 'archive', {'archived': True}),
    ('compression', 'sidebar', {'pinned': True}),
])
async def test_tip_mutation_queues_with_its_workspace_owner(chats, segment, operation, payload):
    store = chats.authority.persistence
    row = store.sessions.get(chats.sid)
    if segment == 'reset':
        chats.send('reset', 'session.mutate', profile='alpha', session_id=chats.sid, request_id='reset',
                   expected_revision=row.runtime_revision, expected_generation=row.runtime_generation,
                   operation='reset', payload={})
        tip = (await chats.sock.reply('reset'))['result']['target_session_id']
        await chats.authority.sessions[chats.sid].task  # idle drain after reset
    else:
        tip = 'compressed-tip'
        _compress(store, chats.sid, tip, row.source)
    assert store.bindings.lineage_owner(tip) == chats.sid != tip
    chats.send(1, 'session.workspace', profile='alpha', session_id=chats.sid, action='pause')
    await chats.wait_for_pause()
    chats.send(2, 'session.mutate', profile='alpha', session_id=tip, request_id='tip', operation=operation,
               expected_revision=store.sessions.get(tip).runtime_revision, payload=payload)
    chats.send(3, 'session.info', profile='alpha', session_id=chats.sid)
    chats.send(4, 'session.info', profile='alpha', session_id=chats.local)
    assert 'result' in await chats.sock.reply(4, timeout=5)
    assert not {1, 2, 3}.intersection(chats.sock.replies)
    chats.release.set()
    assert 'result' in await chats.sock.reply(3, timeout=5)
    assert chats.sock.order[-4:] == [4, 1, 2, 3]
    assert 'result' in chats.sock.replies[2], chats.sock.replies[2]
    updated = store.sessions.get(tip)
    for field, value in payload.items():
        assert getattr(updated, field) == value


@pytest.mark.parametrize('origin', ['settle', 'other_socket', 'reconnect'])
async def test_background_pause_does_not_park_an_attached_socket(chats, rig, monkeypatch, origin):
    # Exercise real admission, but never launch a model to consume the new row.
    monkeypatch.setattr(chats.authority, '_schedule_admitted', lambda ref, receipt: None)
    monkeypatch.setattr(ws, '_WS_WORKSPACE_LANES', 1)
    sock = chats.sock
    if origin == 'settle':
        triage = dict(settled_at=12345.0, settled_through_run=True, snoozed_until=None, snoozed_at=None)
        row = chats.authority.persistence.sessions.get(chats.sid)
        chats.send(1, 'session.mutate', profile='alpha', session_id=chats.sid, operation='sidebar',
                   request_id='settle', expected_revision=row.runtime_revision, payload={'triage': triage})
        assert 'result' in await sock.reply(1)
    else:
        chats.send(1, 'session.workspace', profile='alpha', session_id=chats.sid, action='pause')
    await chats.wait_for_pause()
    if origin == 'reconnect':
        sock.task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(sock.task, 5)
    if origin != 'settle':
        sock = await rig.connect()
        for sid in (chats.sid, chats.local):
            _send(sock, sid, 'session.resume', profile='alpha', session_id=sid)
            assert 'result' in await sock.reply(sid, timeout=5)
    _send(sock, 2, 'prompt.submit', profile='alpha', session_id=chats.sid, submission_id='new', text='continue')
    _send(sock, 3, 'session.info', profile='alpha', session_id=chats.sid)
    _send(sock, 4, 'prompt.submit', profile='alpha', session_id=chats.local, submission_id='other', text='local')
    _send(sock, 5, 'session.interrupt', profile='alpha', session_id=chats.sid, execution_generation=0)
    assert 'result' in await sock.reply(5, timeout=5)
    assert (await sock.reply(4, timeout=5))['result']['status'] == 'queued'
    assert 2 not in sock.replies and 3 not in sock.replies
    assert not chats.authority.persistence.admissions.list(session_id=chats.sid)
    chats.release.set()
    assert 'result' in await sock.reply(3, timeout=5)
    assert sock.replies[2]['result']['status'] == 'queued'
    assert sock.order.index(2) < sock.order.index(3)


async def test_full_workspace_lane_refuses_excess_and_cancel_keeps_the_worker_fenced(paused, monkeypatch, sandbox):
    monkeypatch.setattr(ws, '_WS_WORKSPACE_DEPTH', 2, raising=False)
    for rid in (2, 3):
        paused.send(rid, 'session.workspace', profile='alpha', session_id=paused.sid, action='pause')
    refused = await paused.sock.reply(3, timeout=5)
    assert refused['error']['data'] == {'reason': 'session_busy', 'admitted': False}
    paused.send(4, 'session.info', profile='alpha', session_id=paused.local)
    assert 'result' in await paused.sock.reply(4, timeout=5)
    paused.sock.task.cancel()
    with pytest.raises(asyncio.CancelledError):
        await asyncio.wait_for(paused.sock.task, 5)
    live = paused.authority.sessions[paused.sid]
    assert live.claim_gate.locked() and live.mutation_lock.locked()
    paused.release.set()
    await asyncio.gather(*mutation_tasks(paused.authority))
    assert len(sandbox.paused) == 1
    assert not live.claim_gate.locked() and not live.mutation_lock.locked()
    assert 1 not in paused.sock.replies and 2 not in paused.sock.replies
