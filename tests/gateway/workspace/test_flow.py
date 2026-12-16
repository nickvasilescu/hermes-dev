"""Real authority → cached plugin environment → disposable offline Git remote. No paid provider or GitHub."""
import asyncio
from contextlib import contextmanager
import json
from types import SimpleNamespace

import pytest

from gateway.session_context import scoped_session_key
from gateway.session_policy import policy_scope, restore_policy
from gateway.session_runtime_workers import mutation_tasks
from gateway.workspace.settlement import after_settle
from persistence.conversation.triage import SessionTriage
from terminal_backends.lifecycle import cleanup_vm, ensure_task_env
from tests.gateway.test_session_mutation_model_busy import _owner
from tests.gateway.workspace.test_checkout import BRANCH, REPO, URL
from tests.gateway.workspace.test_routing import desktop, launch, rpc
from tests.waiting import async_wait_until
from tools.calls import handle_function_call

pytest_plugins = ('tests.gateway.workspace.test_checkout', 'tests.gateway.workspace.test_routing')

pytestmark = [pytest.mark.platforms('posix'), pytest.mark.usefixtures('authority_cwd_in_tmp')]


async def _create(owner, sandbox):
    desktop(owner)
    created = await rpc(owner, 'session.create', **launch(sandbox))
    assert 'result' in created, created
    return created['result']['session_id']


@pytest.mark.asyncio
async def test_settlement_never_pauses_an_unfenced_cold_owner(tmp_path, monkeypatch, sandbox):
    store, db, authority, owner, _ = _owner(tmp_path, monkeypatch, None)
    try:
        sid = await _create(owner, sandbox)
        db.sessions.set_triage(sid, SessionTriage(settled_at=100))
        del authority.sessions[sid]
        after_settle(authority, sid)
        await asyncio.gather(*mutation_tasks(authority))
        assert sid not in authority.sessions
        assert not sandbox.paused
        assert 'result' in await rpc(owner, 'session.resume', session_id=sid)
        paused = await rpc(owner, 'session.workspace', session_id=sid, action='pause')
        assert paused['result']['status'] == 'paused'
    finally:
        await owner.close()
        store.close_all_db_handles()


@pytest.mark.asyncio
async def test_settlement_follows_the_receipt_tip_and_a_later_send_cancels_it(tmp_path, monkeypatch, sandbox):
    store, db, authority, owner, _ = _owner(tmp_path, monkeypatch, None)
    try:
        sid = await _create(owner, sandbox)
        entry = dict(db.bindings.receipt(sid).entry, session_id='reset-tip')
        db.bindings.reset_target(epoch=authority.epoch, parent_session_id=sid, entry=entry)
        db.sessions.set_triage('reset-tip', SessionTriage(settled_at=100, settled_through_run=True))
        after_settle(authority, 'reset-tip')
        await asyncio.gather(*mutation_tasks(authority))
        assert len(sandbox.paused) == 1
        # The settle callback has read the old stamp, but admission wins the session gate.
        live = authority.sessions[sid]
        async with live.mutation_lock:
            after_settle(authority, sid)
            await async_wait_until(live.claim_gate.locked)
            db.sessions.stamp_user_message('reset-tip', 110)
        await asyncio.gather(*mutation_tasks(authority))
        assert len(sandbox.paused) == 1
    finally:
        await owner.close()
        store.close_all_db_handles()


@pytest.mark.asyncio
async def test_pause_only_provider_cannot_offer_or_perform_retirement(tmp_path, monkeypatch, sandbox):
    touched = []
    sandbox.create_environment = lambda **kw: touched.append('wake')
    sandbox.desktop_retire = lambda *args: touched.append('delete')
    store, db, _, owner, _ = _owner(tmp_path, monkeypatch, None)
    try:
        sid = await _create(owner, sandbox)
        db.sessions.set_triage(sid, SessionTriage(settled_at=100))
        checked = await rpc(owner, 'session.workspace', session_id=sid, action='check_cleanup')
        assert checked.get('result') == {'status': 'retirement_unavailable'}, checked
        assert not sandbox.paused
        paused = await rpc(owner, 'session.workspace', session_id=sid, action='pause')
        assert paused['result']['status'] == 'paused'
        assert 'error' in await rpc(owner, 'session.workspace', session_id=sid, action='retire',
                                    sandbox_id='vm1', revision='a' * 40)
        assert not touched
    finally:
        await owner.close()
        store.close_all_db_handles()


@pytest.mark.asyncio
@pytest.mark.parametrize('change', ['send', 'disk', 'snapshot', 'branch', 'generation', 'head', 'unchecked'])
async def test_retirement_requires_the_exact_checked_disk_and_still_settled_tip(
        tmp_path, monkeypatch, sandbox, change):
    from gateway.workspace import checkout

    store, db, authority, owner, _ = _owner(tmp_path, monkeypatch, None)
    deleted = []
    revision = 'a' * 40
    generation = 'first'
    confirmed = False

    @contextmanager
    def snapshot(key, disk):
        assert key in sandbox.paused

        def retire():
            deleted.append(disk)
            return {'status': 'retired'}

        source = 'other' if confirmed and change == 'snapshot' else disk
        yield SimpleNamespace(sandbox_id=source, generation=generation,
                              environment=SimpleNamespace(is_local=False, uses_host_filesystem=False),
                              retire=retire)

    def recover(env, action, params, target):
        assert action == 'recoverable'
        if confirmed and change == 'send':
            db.sessions.stamp_user_message('reset-tip', 110)
        if confirmed and change == 'disk':
            sandbox.desktop_status = lambda key: dict(status(key), sandbox_id='replacement')
        return dict(revision=revision, branch=target['branch'], url=URL)

    sandbox.desktop_retirement_snapshot = snapshot
    status = sandbox.desktop_status
    monkeypatch.setattr(checkout, 'operate', recover)
    try:
        sid = await _create(owner, sandbox)
        entry = dict(db.bindings.receipt(sid).entry, session_id='reset-tip')
        db.bindings.reset_target(epoch=authority.epoch, parent_session_id=sid, entry=entry)
        db.sessions.set_triage('reset-tip', SessionTriage(settled_at=100))
        assert db.sessions.get(sid).settled_at is None
        if change == 'unchecked':
            await rpc(owner, 'session.workspace', session_id=sid, action='pause')
        else:
            checked = await rpc(owner, 'session.workspace', session_id=sid, action='check_cleanup')
            assert checked['result']['status'] == 'recoverable', checked
        confirmed = True
        if change == 'generation':
            generation = 'second'
        if change == 'branch':
            sandbox.desktop_status = lambda key: dict(status(key), branch='hermes/00000000')
        if change == 'head':
            revision = 'b' * 40
        reply = await rpc(owner, 'session.workspace', session_id=sid, action='retire',
                          sandbox_id='vm1', revision='a' * 40)
        assert not deleted
        assert 'error' in reply, reply
        if change == 'send':
            assert db.sessions.get('reset-tip').last_user_message_at == 110
            assert 'error' in await rpc(owner, 'session.workspace', session_id=sid, action='check_cleanup')
    finally:
        await owner.close()
        store.close_all_db_handles()


@pytest.mark.asyncio
async def test_review_ship_and_confirmed_retirement_use_the_turns_own_checkout(tmp_path, monkeypatch, sandbox, vm, gh):
    created, retired = [], []
    sandbox.default_cwd = str(vm.root)
    sandbox.repository = REPO
    vm.is_local = vm.uses_host_filesystem = False
    vm.cleanup = lambda: None
    status = sandbox.desktop_status
    sandbox.desktop_status = lambda key: dict(status(key), branch=BRANCH)

    def start(*, cwd, task_id, **kwargs):
        assert cwd == str(vm.root)
        created.append(task_id)
        return vm

    @contextmanager
    def snapshot(key, disk):
        assert key in sandbox.paused and disk == 'vm1'

        def retire():
            retired.append((key, disk))
            return {'status': 'retired'}

        # Only this fixture's offline runner can access the suspended checkout.
        env = SimpleNamespace(is_local=False, uses_host_filesystem=False, execute=vm.execute)
        yield SimpleNamespace(sandbox_id=disk, generation='suspended', environment=env, retire=retire)

    sandbox.create_environment = start
    sandbox.desktop_retirement_snapshot = snapshot
    store, db, authority, owner, _ = _owner(tmp_path, monkeypatch, None)
    try:
        sid = await _create(owner, sandbox)
        route = authority.sessions[sid].route

        async def request(action, **params):
            return await rpc(owner, 'session.workspace', session_id=sid, action=action, **params)

        with scoped_session_key(route), policy_scope(restore_policy(db.bindings.receipt(sid).policy), authority=authority):
            command = f'test "$(git branch --show-current)" = {BRANCH} && printf "review me" > feature.txt'
            result = handle_function_call('terminal', {'command': command}, task_id='turn-task', session_id=sid)
            assert json.loads(result).get('exit_code') == 0, result
            assert ensure_task_env('turn-task') is vm
        assert created[0].endswith('session:' + route)
        path = vm.root / 'feature.txt'
        assert not (tmp_path / 'feature.txt').exists()
        assert (await request('read', path=path.name))['result']['text'] == 'review me'
        review = (await request('review'))['result']
        assert '+review me' in review['text']
        assert len(created) == 1
        shipped = await request('ship', title='Test feature', revision=review['revision'])
        assert shipped.get('result', {}).get('url') == URL, shipped
        assert vm.git('show', BRANCH + ':feature.txt', bare=True) == 'review me'
        assert REPO in db.sessions.get(sid).linked_prs_json
        assert 'error' in await request('check_cleanup')
        db.sessions.set_triage(sid, SessionTriage(settled_at=12345.0))
        assert 'error' in await request('check_cleanup')  # still open
        gh.update(state='MERGED', mergedAt='2026-01-01T00:00:00Z')
        (vm.root.parent / 'response').write_text(json.dumps([gh]))
        sandbox.paused.clear()
        pause = sandbox.desktop_pause

        def last_write(key):
            path.write_text('written just before suspension')
            return pause(key)

        sandbox.desktop_pause = last_write
        assert 'error' in await request('check_cleanup')
        assert path.read_text() == 'written just before suspension'
        sandbox.desktop_pause = pause
        path.write_text('review me')
        checked = await request('check_cleanup')
        assert checked.get('result', {}).get('status') == 'recoverable', checked
        confirm = {key: checked['result'][key] for key in ('revision', 'sandbox_id')}
        assert not retired
        path.write_text('not shipped')
        assert 'error' in await request('retire', **confirm)
        assert not retired
        path.write_text('review me')
        assert (await request('check_cleanup'))['result'] == checked['result']
        assert (await request('retire', **confirm))['result']['status'] == 'retired'
        assert retired == [(created[0], 'vm1')]
        assert len(created) == 1  # no restore of a writable VM to inspect its paused disk
    finally:
        for key in set(created):
            cleanup_vm(key)
        await owner.close()
        store.close_all_db_handles()
