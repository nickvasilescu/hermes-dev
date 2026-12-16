"""A migrated Bot Chat keeps its binding; current owner controls only their own links."""
from dataclasses import replace

import pytest
import pytest_asyncio

from gateway.orchestration.ledger import ledger
from gateway.orchestration.monitor import _report_target, reconcile
from gateway.owner_identity import host_owner_subject
from gateway.session_controls import AuthorityConnection
from gateway.session_persistence import authority_persistence
from tests.gateway.orchestration.test_inbox import remote
from tests.gateway.orchestration.test_threads import DesktopTransport, issue, rpc
from tests.gateway.test_moved_store_session_restore import _serving
from tests.gateway.test_session_authorities_multiplex import _reserve_homes
from tests.waiting import async_wait_until

pytest_plugins = ('tests.gateway.orchestration.test_threads',)


def _native(auth, subject, *, operator=True, relay=False):
    identity = dict(user_id=subject, provider='local', native_bootstrap=True, profile_scope='host',
                    profile_id=auth.profile_id, instance_id=auth.instance_id, relayed_login=relay,
                    capabilities=['session:create', 'session:read', 'session:submit', 'session:control'])
    return AuthorityConnection(auth, DesktopTransport(), identity, operator=operator)


@pytest_asyncio.fixture
async def parent_seed(tmp_path, monkeypatch):
    # Mint the original receipt and ID together, then reopen that store at a different path.
    old = tmp_path / 'previous'
    old.mkdir()
    root, homes = _reserve_homes(old, monkeypatch, names=())
    async with _serving(root, homes, root) as auth:
        conn = _native(auth, 'uid:987654321')
        try:
            chat = await rpc(conn, 'session.create', request_id='old', source='gui', title='Bot Chat',
                             hidden=True, cwd=str(tmp_path), model='m', toolsets=[])
        finally:
            await conn.close()
    return root, chat['session_id']


@pytest.mark.asyncio
async def test_host_operator_in_imported_bot_chat(host):
    auth = host.owner.authority
    store = authority_persistence(auth)
    previous = store.bindings.receipt(host.parent).principal_id
    original = _native(auth, previous)
    assert previous == 'uid:987654321' and previous != host_owner_subject()
    conn = _native(auth, host_owner_subject())
    host.owner = conn
    remote(host)
    try:
        await rpc(conn, 'session.resume', session_id=host.parent)
        assert store.bindings.receipt(host.parent).profile_id != auth.profile_id
        assert await rpc(conn, 'session.work_threads', session_id=host.parent) == {'threads': []}
        catalog, started = await issue(host, {'action': 'catalog'},
                                       {'action': 'start', 'title': 'Device verification', 'task': 'Review'})
        assert [a['profile'] for a in catalog['agents']] == ['default']
        assert started['session_id'] != host.parent
        assert (await rpc(original, 'session.work_threads', session_id=host.parent))['threads'] == []
        assert store.bindings.receipt(host.parent).principal_id == previous
        sid = started['session_id']
        await async_wait_until(lambda: sid in auth.executing, timeout=8, what='worker started')
        link, = await ledger(auth).linked(host.parent, conn.actor.subject)
        assert _report_target(auth, link)
        assert not _report_target(auth, replace(link, parent_admission=''))
        assert not _report_target(auth, replace(link, parent_admission='unknown'))
        host.release.set()
        await async_wait_until(lambda: sid not in auth.executing, timeout=8, what='worker done')
        del auth._work_thread_ledger

        async def delivered():
            await reconcile(auth)
            item, = (await rpc(conn, 'session.work_threads', session_id=host.parent))['threads']
            return item['reported'] and item['session_id'] == sid

        await async_wait_until(delivered, timeout=8, what='report in imported parent')
        await reconcile(auth)
        history = (await rpc(conn, 'session.resume', session_id=host.parent))['messages']
        note, = [msg for msg in history if msg.get('display_kind') == 'async_delegation_complete']
        assert 'Device verification' in note['display_metadata']['display_text']
    finally:
        host.release.set()
        await original.close()
        await conn.close()


@pytest.mark.asyncio
@pytest.mark.parametrize('operator,subject,relay', [(False, None, False), (True, 'uid:unrelated', False),
                                                    (True, None, True)])
async def test_foreign_parent_still_refused(host, operator, subject, relay):
    conn = _native(host.owner.authority, subject or host_owner_subject(), operator=operator, relay=relay)
    try:
        result = await conn.dispatch({'id': 2, 'method': 'session.work_threads',
                                      'params': {'session_id': host.parent}})
        assert 'error' in result
    finally:
        await conn.close()


@pytest.mark.asyncio
async def test_same_home_other_uid_is_not_a_migration(host):
    # A user change alone does not authorize a takeover at the original home.
    from gateway.orchestration import bridge
    auth = host.owner.authority
    binding = authority_persistence(auth).bindings.receipt(host.parent)
    same_home = replace(binding, profile_id=auth.profile_id)
    row = authority_persistence(auth).sessions.get_by_title('Bot Chat')
    assert not bridge._moved_parent(auth, row, same_home, host_owner_subject())