"""Canonical admission, frozen policy and session-scoped workspace controls, without paid VMs."""
import json
from dataclasses import asdict
from types import SimpleNamespace

import pytest

from agent import terminal_env_registry as registry
from agent.terminal_env_provider import TerminalEnvironmentProvider
from gateway.session_context import scoped_session_key
from gateway.session_policy import policy_for_source, policy_scope, refused_turn_result, restore_policy
from gateway.session_policy_refresh import refreshed_policy
from persistence.core.errors import AuthorityRefusal
from tests.gateway.test_session_mutation_model_busy import _owner
from tools.terminal_tool import _get_env_config, _resolve_container_task_id

pytestmark = pytest.mark.usefixtures('authority_cwd_in_tmp')


class Sandbox(TerminalEnvironmentProvider):
    name = 'test-sandbox'
    display_name = 'Test sandbox'
    default_cwd = '/remote/project'
    skip_container_guards = False
    repository = 'example/app'
    base = 'main'

    def __init__(self, path):
        self.path = path
        self.paused = []

    def is_available(self):
        return True

    def desktop_target(self, cwd):
        if cwd == self.path:
            return dict(backend=self.name, repository=self.repository, base=self.base, label=self.display_name)

    def desktop_usage(self):
        return dict(backend=self.name, label=self.display_name, minutes=10, daily_minutes=90, estimated_usd=0.1)

    def desktop_status(self, task_id):
        return dict(status='paused' if task_id in self.paused else 'active', sandbox_id='vm1',
                    repository=self.repository, base=self.base, branch='hermes/0a0b0c0d')

    def desktop_pause(self, task_id):
        self.paused.append(task_id)
        return self.desktop_status(task_id)

    def create_environment(self, **kw):
        raise AssertionError('discovery, admission, status and pause must not start a sandbox')


@pytest.fixture
def sandbox(tmp_path, monkeypatch):
    backend = Sandbox(str(tmp_path))
    monkeypatch.setitem(registry._registry._providers, backend.name, backend)
    return backend


def desktop(owner):
    owner.native_owner = True
    owner.transport = SimpleNamespace(desktop_local=True)


async def rpc(owner, method, **params):
    return await owner.dispatch(dict(id=1, method=method, params=params))


def launch(sandbox, request_id='cloud'):
    return dict(request_id=request_id, source='gui', cwd=sandbox.path, cwd_explicit=True,
                model='frozen', toolsets=[], execution_target=sandbox.name,
                execution_repository=sandbox.repository, execution_base=sandbox.base)


@pytest.mark.asyncio
async def test_create_requires_the_exact_mapping_offered_at_discovery(tmp_path, monkeypatch, sandbox):
    store, _, authority, owner, _ = _owner(tmp_path, monkeypatch, None)
    try:
        desktop(owner)
        offered = await rpc(owner, 'workspace.targets', cwd=sandbox.path)
        selected, = offered['result']['targets']
        params = dict(launch(sandbox), execution_target=selected['backend'],
                      execution_repository=selected['repository'], execution_base=selected['base'])
        before = set(authority.sessions)
        legacy = params.copy()
        del legacy['execution_repository'], legacy['execution_base']
        assert 'error' in await rpc(owner, 'session.create', **legacy)
        for field, replacement in (('repository', 'example/other'), ('base', 'release')):
            setattr(sandbox, field, replacement)
            refused = await rpc(owner, 'session.create', **params)
            assert refused['error']['data']['reason'] == 'workspace_unavailable', refused
            setattr(sandbox, field, selected[field])
        for field in ('execution_target', 'execution_repository', 'execution_base'):
            partial = params.copy()
            del partial[field]
            assert 'error' in await rpc(owner, 'session.create', **partial)
            assert 'error' in await rpc(owner, 'session.create', **{**params, field: ' '})
        assert set(authority.sessions) == before
        created = await rpc(owner, 'session.create', **params)
        request = created['result']['info']['launch_request']
        assert request['execution_repository'] == selected['repository']
        assert request['execution_base'] == selected['base']
    finally:
        await owner.close()
        store.close_all_db_handles()


@pytest.mark.asyncio
async def test_cloud_creation_is_a_frozen_session_choice_not_a_profile_switch(tmp_path, monkeypatch, sandbox):
    store, db, authority, owner, local = _owner(tmp_path, monkeypatch, None)
    try:
        desktop(owner)
        offered = await rpc(owner, 'workspace.targets', cwd=sandbox.path)
        assert offered.get('result') == {'targets': [sandbox.desktop_target(sandbox.path)]}, offered
        created = await rpc(owner, 'session.create', **launch(sandbox))
        assert 'result' in created, created
        sid = created['result']['session_id']
        assert created['result']['info']['launch_request']['execution_target'] == sandbox.name
        live = authority.sessions[sid]
        policy = restore_policy(db.bindings.receipt(sid).policy)
        request = json.loads(policy.request_json)
        for changed in ({**request, 'execution_base': 'other'}, {**request, 'execution_repository': 'other/app'}):
            with pytest.raises(AuthorityRefusal):
                restore_policy(dict(asdict(policy), request_json=json.dumps(changed)))
        del request['execution_base']
        with pytest.raises(AuthorityRefusal):
            restore_policy(dict(asdict(policy), request_json=json.dumps(request)))
        # Earlier receipts stored the mapping only in the frozen config, not the public launch.
        del request['execution_repository']
        legacy = restore_policy(dict(asdict(policy), request_json=json.dumps(request)))
        with policy_scope(legacy, authority=authority):
            assert _get_env_config()['env_type'] == sandbox.name
        assert json.loads(policy.terminal_json)['TERMINAL_CWD'] == sandbox.default_cwd
        updated, _, _ = refreshed_policy(policy, {}, {'TERMINAL_ENV': 'local'})
        assert updated.terminal_json == policy.terminal_json
        with scoped_session_key(live.route), policy_scope(updated, authority=authority):
            assert _get_env_config()['env_type'] == sandbox.name
            task_id = _resolve_container_task_id('some-tool-call')
        assert task_id.endswith('session:' + live.route)
        original = policy_for_source(authority.runner, authority.sessions[local.session_id].source)
        assert json.loads(original.terminal_json)['TERMINAL_ENV'] == 'local'
        assert 'error' in await rpc(owner, 'session.create', **{**launch(sandbox), 'execution_target': 'local'})
        corrupted = dict(asdict(policy), terminal_json=original.terminal_json)
        with pytest.raises(AuthorityRefusal):
            restore_policy(corrupted)
        del authority.sessions[sid]
        resumed = await rpc(owner, 'session.resume', session_id=sid)
        assert resumed['result']['info']['terminal_backend'] == sandbox.name
        paused = await rpc(owner, 'session.workspace', session_id=sid, action='pause')
        assert paused.get('result', {}).get('status') == 'paused', paused
        assert sandbox.paused == [task_id]
        sandbox.repository = 'example/other'
        with pytest.raises(AuthorityRefusal) as changed, policy_scope(policy, authority=authority):
            pytest.fail('a changed binding must not get a turn')
        result = refused_turn_result(policy, changed.value)
        assert result is not None
        assert result['api_calls'] == 0 and result['failure_retryable'] is False
        assert 'sandbox project changed' in result['final_response']
        assert result['error_surface']['code'] == 'workspace_unavailable'
    finally:
        await owner.close()
        store.close_all_db_handles()


@pytest.mark.asyncio
async def test_cold_sidebar_and_project_rows_follow_the_workspace_owner_after_compression(tmp_path, monkeypatch, sandbox):
    from gateway.pr_watch import PrWatcher
    from gateway.session_pr_links import apply_pr_link
    from hermes_cli.web_server_sessions import _session_rows
    from persistence import SessionId
    from persistence.conversation.lineage import CompressionChild
    from persistence.conversation.messages import NewMessage
    from tui_gateway.methods_projects import _project_tree_row

    store, db, authority, owner, local = _owner(tmp_path, monkeypatch, None)
    try:
        desktop(owner)
        sid = (await rpc(owner, 'session.create', **launch(sandbox)))['result']['session_id']
        del authority.sessions[sid]
        assert db.coordination.try_acquire_compression_lock(session_id=sid, holder='fixture')
        try:
            db.lineage.publish_compression_child(
                sid, CompressionChild(session_id=SessionId('tip'), source='gui'),
                [NewMessage.from_live({'role': 'user', 'content': 'task'})], compression_lock_holder='fixture')
        finally:
            db.coordination.release_compression_lock(session_id=sid, holder='fixture')
        for target in ('tip', local.session_id):
            db.sessions.update_cwd(target, sandbox.path, 'host-branch', sandbox.path)
        apply_pr_link(db, 'tip', 'link', 'example/host', 11, source='branch')
        apply_pr_link(db, 'tip', 'link', 'example/app', 42, source='ship')
        apply_pr_link(db, 'tip', 'link', 'example/host', 12, source='branch')
        rows = {row['id']: row for row in _session_rows(db, limit=20, compact_rows=True, order_by_last_active=True)}
        assert not rows[local.session_id].get('cloud_workspace')
        assert rows[local.session_id]['git_branch'] == 'host-branch'
        entry = db.sessions.summary('tip')
        for row in (rows['tip'], entry.as_list_row(), _project_tree_row(entry)):
            assert row.get('cloud_workspace') is True
            assert row['git_branch'] is None and row['cwd'] == sandbox.path
            assert [link['number'] for link in row['linked_prs']] == [42]
            assert 'request_json' not in row and 'execution_repository' not in row
        apply_pr_link(db, 'tip', 'watch', 'example/app', 42)
        wakes = []

        async def wake(_authority, target, text):
            wakes.append(target)
            return True

        watcher = PrWatcher(authority, read=lambda *a, **kw: {'state': 'merged'}, wake=wake,
                            branch_pr=lambda *a, **kw: None, blockers=lambda *a: ())
        await watcher.run_pass()
        assert wakes == [sid]
    finally:
        await owner.close()
        store.close_all_db_handles()


@pytest.mark.asyncio
async def test_cloud_pr_watcher_ignores_host_branch_even_when_previously_inferred(tmp_path, monkeypatch, sandbox):
    from gateway.pr_watch import PrWatcher
    from gateway.session_pr_links import apply_pr_link, watch_command

    store, db, authority, owner, local = _owner(tmp_path, monkeypatch, None)
    try:
        desktop(owner)
        sid = (await rpc(owner, 'session.create', **launch(sandbox)))['result']['session_id']
        del authority.sessions[sid]
        for target in (sid, local.session_id):
            db.sessions.update_cwd(target, sandbox.path, 'host-branch', sandbox.path)
        candidates = db.sessions.branch_link_candidates(since=0, limit=10)
        assert [row['id'] for row in candidates] == [local.session_id]
        apply_pr_link(db, sid, 'link', 'example/app', 12, source='branch')
        assert watch_command(db, sid, '').startswith('No open pull request')
        reads = []

        def read(repo, number, cwd, *, base_env):
            assert cwd != sandbox.path
            reads.append(number)
            return {'state': 'merged'}

        watcher = PrWatcher(authority, read=read, branch_pr=lambda *a, **kw: None, blockers=lambda *a: ())
        await watcher.run_pass()
        assert not reads and db.sessions.get(sid).settled_at is None
        # Explicitly shipping a previously inferred PR must make it a real link.
        apply_pr_link(db, sid, 'link', 'example/app', 42, source='branch')
        apply_pr_link(db, sid, 'link', 'example/app', 42, source='ship')
        await watcher.run_pass()
        assert reads == [42] and db.sessions.get(sid).settled_at is not None
    finally:
        await owner.close()
        store.close_all_db_handles()


@pytest.mark.asyncio
async def test_settle_pauses_without_discarding_or_waking_the_guest(tmp_path, monkeypatch, sandbox):
    from tests.waiting import async_wait_until

    store, db, authority, owner, _ = _owner(tmp_path, monkeypatch, None)
    try:
        desktop(owner)
        sid = (await rpc(owner, 'session.create', **launch(sandbox)))['result']['session_id']
        live = authority.sessions[sid]
        revision = db.sessions.get(sid).runtime_revision
        triage = dict(settled_at=12345.0, settled_through_run=True, snoozed_until=None, snoozed_at=None)
        reply = await rpc(owner, 'session.mutate', session_id=sid, request_id='settle', operation='sidebar',
                          expected_revision=revision, payload={'triage': triage})
        assert 'result' in reply, reply
        await async_wait_until(lambda: bool(sandbox.paused), timeout=3, what='the settled sandbox is paused')
        assert sandbox.paused[0].endswith('session:' + live.route)
        assert 'error' in await rpc(owner, 'session.workspace', session_id=sid, action='terminal_io',
                                    terminal_id='0' * 32, cursor=0)
        assert 'error' in await rpc(owner, 'session.workspace', session_id=sid, action='retire',
                                    sandbox_id='different', revision='a' * 40)
        assert db.sessions.get(sid).settled_at == 12345.0
    finally:
        await owner.close()
        store.close_all_db_handles()


@pytest.mark.asyncio
async def test_workspace_operations_require_the_native_desktop_and_the_bound_project(tmp_path, monkeypatch, sandbox):
    store, _, _, owner, local = _owner(tmp_path, monkeypatch, None)
    try:
        params = launch(sandbox)
        assert 'error' in await rpc(owner, 'session.create', **params)
        assert 'error' in await rpc(owner, 'workspace.usage')
        owner.native_owner = True
        assert 'error' in await rpc(owner, 'session.create', **params)
        desktop(owner)
        usage = await rpc(owner, 'workspace.usage')
        assert usage.get('result') == {'providers': [sandbox.desktop_usage()]}, usage
        for change in ({'cwd': str(tmp_path.parent)}, {'source': 'cli'}, {'safe_mode': True},
                       {'cwd_explicit': False}, {'title': 'Bot Chat'}, {'execution_target': 'missing'}):
            assert 'error' in await rpc(owner, 'session.create', **{**params, **change})
        assert 'error' in await rpc(owner, 'session.workspace', session_id=local.session_id, action='pause')
        assert not sandbox.paused
    finally:
        await owner.close()
        store.close_all_db_handles()
