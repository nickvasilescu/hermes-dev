"""The real delegate_task dispatcher against a Desktop policy and offline provider."""
import json
import subprocess
import threading
from dataclasses import asdict
from functools import partial
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

import pytest

from tests.fakes.fake_llm_provider import FakeLLMServer, MODEL_ID, Text, ToolCall
from run_agent import AIAgent
from agent.prompt_builder import _clear_backend_probe_cache
from agent.subagents import continuation
from agent.subagents.registry import _recent_subagents
from persistence.authority.subagents import SubagentWrite
from terminal_backends.environment import EnvironmentConnectionError
from tools import terminal_tool as terminal
from tools.builtin.files import tool as files
from tools.delegate_task_tool import delegate_task
from tests.tools.test_delegate_continue import _ScriptedModel, _parent, _completion
from tests.gateway.workspace.test_checkout import BRANCH, REPO
from tests.gateway.workspace.test_routing import desktop, rpc
from tests.gateway.test_session_mutation_model_busy import _owner
from tools.calls import handle_function_call
from tools.terminal_tool import _get_env_config, _resolve_container_task_id
from gateway.session_context import scoped_session_key
from gateway.session_policy import build_policy, policy_scope, restore_policy
from hermes_cli.config import load_config_readonly, set_config_value
from tools.registry import registry
from tools.schemas import get_tool_definitions

pytest_plugins = ('tests.gateway.workspace.test_routing', 'tests.gateway.workspace.test_checkout')


def _policy(sandbox, *, desktop=True, cwd=None, **overrides):
    params = dict(source='gui', cwd=cwd or sandbox.path, cwd_explicit=True, toolsets=['terminal', 'file', 'delegation'])
    params.update(overrides)
    cfg = {'delegation': load_config_readonly()['delegation']}
    policy = build_policy(params, cfg, profile_terminal=False, client_local=desktop, desktop_local=desktop)
    return restore_policy(asdict(policy))


def _schema(policy):
    with scoped_session_key('parent'), policy_scope(policy):
        definition, = registry.get_definitions({'delegate_task'})
        return definition['function']['parameters']['properties']['tasks']


def test_only_opted_in_native_project_offers_isolated_children(sandbox, tmp_path):
    before = _policy(sandbox)
    set_config_value('delegation.cloud_workspace', sandbox.name)
    set_config_value('delegation.max_concurrent_children', '30')
    other = tmp_path / 'different'
    other.mkdir()
    for policy in (before, _policy(sandbox, desktop=False), _policy(sandbox, cwd=str(other)),
                   _policy(sandbox, cwd_explicit=False), _policy(sandbox, yolo=True)):
        assert 'workspace' not in _schema(policy)['items']['properties']
    policy = _policy(sandbox)
    tasks = _schema(policy)
    assert tasks['maxItems'] == 30
    assert tasks['items']['properties']['workspace']['enum'] == ['inherit', 'cloud']
    assert json.loads(policy.terminal_json)['TERMINAL_ENV'] == 'local'
    assert _schema(policy) == tasks


def _cloud_tasks(count):
    return [{'goal': f'Benchmark implementation number {i}', 'workspace': 'cloud'} for i in range(count)]


@pytest.fixture
def tree(tmp_path):
    tree = tmp_path / '.worktrees' / 'experiment'
    for args in (['init', '-b', 'main'], ['-c', 'user.name=Agent', '-c', 'user.email=test@example.org',
                                        'commit', '--allow-empty', '-m', 'init'],
                 ['worktree', 'add', '-b', 'experiment', str(tree)]):
        subprocess.run(['git', *args], cwd=tmp_path, check=True, timeout=20)
    return tree


@pytest.mark.asyncio
@pytest.mark.platforms('posix')
@pytest.mark.usefixtures('authority_cwd_in_tmp')
async def test_native_worktree_admits_workers_without_changing_parent(sandbox, tmp_path, monkeypatch, tree):
    from gateway import run

    store, db, authority, owner, _ = _owner(tmp_path, monkeypatch, None)
    try:
        desktop(owner)
        set_config_value('delegation.cloud_workspace', sandbox.name)
        monkeypatch.setattr(run, '_load_gateway_config', lambda *a: {'delegation': {'cloud_workspace': sandbox.name}})
        created = await rpc(owner, 'session.create', request_id='tree', source='gui', cwd=str(tree),
                            cwd_explicit=True, model='frozen', toolsets=['delegation', 'terminal', 'file'])
        sid = created['result']['session_id']
        del authority.sessions[sid]
        resumed = await rpc(owner, 'session.resume', session_id=sid)
        assert resumed['result']['info']['terminal_backend'] == 'local'
        policy = restore_policy(db.bindings.receipt(sid).policy)
        assert policy.cwd == str(tree)
        assert 'workspace' in _schema(policy)['items']['properties']
        assert not sandbox.paused
    finally:
        await owner.close()
        store.close_all_db_handles()


def test_cloud_refuses_effective_images_before_building_only_the_affected_child(sandbox):
    set_config_value('delegation.cloud_workspace', sandbox.name)
    parent, model = _parent(), _ScriptedModel()
    task, = _cloud_tasks(1)
    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=model):
        denied = json.loads(delegate_task(tasks=[task], images=['private.png'], parent_agent=parent))
        assert 'attachments' in denied.get('error', '') and not model.builds, denied
        local = {'goal': 'Inspect the inherited workspace', 'images': ['https://example.test/local.png']}
        with patch('agent.image_routing.decide_image_input_mode', return_value='text'):
            mixed = json.loads(delegate_task(tasks=[dict(task, images=['private.png']), local], parent_agent=parent))
        refused, inherited = mixed['results']
        assert 'attachments' in refused['error'] and inherited['status'] == 'completed'
        assert len(model.builds) == 1 and local['images'][0] in model.turns[0]['message']


def test_inherited_external_command_cannot_bypass_worker_tools(sandbox):
    set_config_value('delegation.cloud_workspace', sandbox.name)
    parent = _parent()
    parent.api_mode, parent.acp_command = 'acp', 'external-agent'
    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent') as build:
        result = json.loads(delegate_task(tasks=_cloud_tasks(1), parent_agent=parent))
        assert 'error' in result, str(result)[:240]
        build.assert_not_called()


def test_budget_refusal_cannot_claim_a_disk_from_status_alone(sandbox):
    set_config_value('delegation.cloud_workspace', sandbox.name)
    parent, model = _parent(), _ScriptedModel()
    attempted = []

    def exhausted(*, task_id, **kwargs):
        attempted.append(task_id)
        raise RuntimeError('private diagnostic: exhausted')

    # A failed acquisition can still leave a matching route visible in inventory.
    sandbox.create_environment = exhausted
    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=model):
        result = delegate_task(tasks=_cloud_tasks(1), parent_agent=parent)
        entry, = json.loads(result)['results']
        assert entry['status'] != 'completed' and not model.turns
        assert entry['workspace']['status'] == 'pause_unconfirmed'
        assert 'private diagnostic' not in result
        assert len(attempted) == 1 and not sandbox.paused


def test_parallel_children_have_independent_cloud_keys_and_release_every_lease(sandbox):
    count = 30
    set_config_value('delegation.cloud_workspace', sandbox.name)
    set_config_value('delegation.max_concurrent_children', str(count))
    set_config_value('delegation.worktree_isolation', 'true')
    parent = _parent()
    built, closed, observed = [], [], []
    barrier = threading.Barrier(count, timeout=25)
    model = _ScriptedModel()

    def start(*, cwd, task_id, **kwargs):
        assert cwd == sandbox.default_cwd
        built.append(task_id)
        return SimpleNamespace(is_local=False, uses_host_filesystem=False, cwd=cwd,
                               execute=lambda *a, **kw: {'returncode': 0, 'output': '{"verified":true}'},
                               cleanup=lambda **kw: closed.append(task_id))

    def build(**kw):
        child = model(**kw)

        def run(task_id, **kwargs):
            observed.append((_resolve_container_task_id(task_id), _get_env_config()['env_type']))
            barrier.wait()
            return {'final_response': f'benchmark {task_id}', 'completed': True, 'api_calls': 1}

        child.run_conversation.side_effect = run
        return child

    sandbox.create_environment = start
    status = sandbox.desktop_status
    sandbox.desktop_status = lambda key: dict(status(key), sandbox_id=key, branch='hermes/' + key[-16:])
    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=build):
        key = _resolve_container_task_id('parent')
        result = json.loads(delegate_task(tasks=_cloud_tasks(count), parent_agent=parent))
        assert _resolve_container_task_id('parent') == key
        assert _get_env_config()['env_type'] == 'local'
    assert 'results' in result, str(result)[:400]
    entries = result['results']
    assert len(entries) == count and all(r['status'] == 'completed' for r in entries), entries[0]
    assert len(set(built)) == len(built) == len(observed) == count
    assert key not in built and all('session:' in k for k in built)
    assert set(observed) == {(k, sandbox.name) for k in built}
    assert sorted(closed) == sorted(built) == sorted(sandbox.paused)
    assert all(r['workspace']['status'] == 'paused' and 'worktree' not in r for r in entries)
    assert all(set(b['enabled_toolsets']) == {'terminal', 'file'} for b in model.builds)


def test_remapped_or_disabled_cloud_refuses_before_child_construction(sandbox):
    set_config_value('delegation.cloud_workspace', sandbox.name)
    parent = _parent()
    policy = _policy(sandbox)
    with scoped_session_key('parent'), policy_scope(policy), patch('run_agent.AIAgent') as build:
        sandbox.base = 'release'
        assert 'error' in json.loads(delegate_task(tasks=_cloud_tasks(1), parent_agent=parent))
        sandbox.base = 'main'
        set_config_value('delegation.cloud_workspace', 'different')
        assert 'error' in json.loads(delegate_task(tasks=_cloud_tasks(1), parent_agent=parent))
        build.assert_not_called()


@pytest.fixture
def worker_guest(sandbox, vm):
    set_config_value('delegation.cloud_workspace', sandbox.name)
    sandbox.default_cwd, sandbox.repository = str(vm.root), REPO
    vm.is_local = vm.uses_host_filesystem = False
    vm.cwd = str(vm.root)
    vm.execute = partial(vm.execute, timeout=15)
    guest = SimpleNamespace(keys=[], closed=[], on_wake={}, status=dict(sandbox.desktop_status(''), branch=BRANCH))

    def start(*, task_id, **kw):
        guest.keys.append(task_id)
        guest.status.update(status='active')
        guest.status.update(guest.on_wake)
        vm.cleanup = lambda **kw: guest.closed.append(task_id)
        return vm

    def pause(key):
        sandbox.paused.append(key)
        guest.status.update(status='paused')
        return guest.status.copy()

    sandbox.create_environment = start
    sandbox.desktop_status = lambda key: guest.status.copy()
    sandbox.desktop_pause = pause
    return guest


@pytest.mark.platforms('posix')
def test_cloud_pause_failure_keeps_review_and_redacts_provider_error(sandbox, worker_guest):
    parent, model = _parent(), _ScriptedModel()
    with patch.object(sandbox, 'desktop_pause', side_effect=RuntimeError('private diagnostic')) as pause:
        with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=model):
            result = delegate_task(tasks=_cloud_tasks(1), parent_agent=parent)
        pause.assert_called_once_with(worker_guest.keys[0])
    entry, = json.loads(result)['results']
    assert entry['status'] == 'completed' and entry['workspace']['review'] == 'clean'
    assert entry['workspace']['status'] == 'pause_unconfirmed' and 'private diagnostic' not in result
    assert worker_guest.closed == worker_guest.keys


@pytest.mark.platforms('posix')
@pytest.mark.parametrize('change', [('switch', 'main'), ('remote', 'set-url', 'origin', 'git@github.com:example/wrong.git'),
                                    ('update-ref', '-d', 'refs/remotes/origin/main')])
def test_cloud_checks_guest_before_first_turn_and_releases_on_refusal(sandbox, vm, worker_guest, change):
    parent, model = _parent(), _ScriptedModel()
    vm.git(*change)
    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=model):
        result = delegate_task(tasks=_cloud_tasks(1), parent_agent=parent)
    entry, = json.loads(result)['results']
    assert entry['status'] == 'error' and not model.turns, entry
    assert 'wrong.git' not in result
    assert len(worker_guest.keys) == 1 and worker_guest.keys == worker_guest.closed == sandbox.paused


@pytest.mark.platforms('posix')
@pytest.mark.parametrize('invalid', [dict(sandbox_id=''), dict(status='retired'), dict(repository='example/other'),
                                     dict(base='release'), dict(branch='private diagnostic')])
def test_cloud_requires_active_mapped_disk_before_model(sandbox, worker_guest, invalid):
    parent, model = _parent(), _ScriptedModel()
    worker_guest.on_wake.update(invalid)
    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=model):
        entry, = json.loads(delegate_task(tasks=_cloud_tasks(1), parent_agent=parent))['results']
    assert entry['status'] == 'error' and not model.turns, entry
    assert len(worker_guest.keys) == 1 and worker_guest.keys == worker_guest.closed
    assert 'private diagnostic' not in json.dumps(entry) and not sandbox.paused


@pytest.mark.platforms('posix')
def test_model_loop_uses_remote_tools_and_returns_review_to_local_coordinator(sandbox, vm, worker_guest, monkeypatch):
    monkeypatch.chdir(sandbox.path)
    _clear_backend_probe_cache()
    # The real parent chooses a cloud placement. Only the model endpoint and VM are offline.
    worker_replies = iter([
        ToolCall('terminal', {'command': 'printf measured > measurement.txt'}),
        ToolCall('read_file', {'path': 'measurement.txt'}),
        Text('benchmark complete'),
    ])
    dispatch, worker_turns = [], []

    def respond(record):
        body = record['body']
        tools = {tool['function']['name'] for tool in body['tools']}
        message = body['messages'][-1]
        if 'delegate_task' in tools:
            if message['role'] == 'user':
                return ToolCall('delegate_task', {'tasks': _cloud_tasks(1)})
            dispatch.append(message['content'])
            return Text('checking')
        worker_turns.append((tools, message['content']))
        return next(worker_replies, Text('done'))

    with FakeLLMServer(respond) as endpoint, scoped_session_key('parent'), policy_scope(_policy(sandbox)):
        parent = AIAgent(base_url=endpoint.base_url, api_key='test-key', provider='custom', model=MODEL_ID,
                         enabled_toolsets=['terminal', 'file', 'delegation'], platform='cli', quiet_mode=True,
                         skip_memory=True, skip_context_files=True, max_iterations=5)
        try:
            parent.run_conversation('Compare one isolated implementation')
            assert dispatch and 'delegation_id' in dispatch[0], dispatch
            done = _completion(json.loads(dispatch[0])['delegation_id'])
        finally:
            parent.close()
        assert len(worker_turns) == 3, str(done['results'])[:560]
        assert all(tools == {'terminal', 'read_file', 'search_files', 'write_file', 'patch'}
                   for tools, _ in worker_turns)
        assert 'measured' in worker_turns[-1][1], worker_turns[-1]
        assert (vm.root / 'measurement.txt').read_text(encoding='utf-8-sig') == 'measured'
        assert not Path('measurement.txt').exists()
        assert len(sandbox.paused) == 1
        assert worker_guest.keys == sandbox.paused  # even a cold prompt must not provision a second lease
        result, = done['results']
        assert result['summary'] == 'benchmark complete'
        assert result['workspace']['status'] == 'paused' and result['workspace']['review_path']


def test_shared_tool_cache_does_not_transfer_cloud_capability_between_chats(sandbox):
    from agent import terminal_env_registry

    set_config_value('delegation.cloud_workspace', sandbox.name)
    earlier = _policy(sandbox)
    alternate = type(sandbox)(sandbox.path)
    alternate.name = 'other-sandbox'
    set_config_value('delegation.cloud_workspace', alternate.name)
    with patch.dict(terminal_env_registry._registry._providers, {alternate.name: alternate}):
        native, remote = _policy(alternate), _policy(alternate, desktop=False)
        for policy, expected in ((remote, False), (native, True), (earlier, False), (native, True)):
            with scoped_session_key('parent'), policy_scope(policy):
                definitions = get_tool_definitions(enabled_toolsets=['delegation'], quiet_mode=True)
                fn = next(t['function'] for t in definitions if t['function']['name'] == 'delegate_task')
                assert ('workspace' in fn['parameters']['properties']['tasks']['items']['properties']) == expected


def test_worker_forbids_host_and_detached_execution_at_dispatch(sandbox):
    from agent.subagents import cloud
    from gateway.workspace.delegation import selection

    set_config_value('delegation.cloud_workspace', sandbox.name)
    with scoped_session_key('parent'), policy_scope(_policy(sandbox)):
        placement = cloud.Placement(selection(load_config_readonly()['delegation']), 'worker-test')
        with cloud.scope(placement):
            tools = get_tool_definitions(enabled_toolsets=['terminal', 'file', 'web'], quiet_mode=True)
            assert {t['function']['name'] for t in tools} <= {'terminal', 'read_file', 'search_files', 'write_file', 'patch'}
            for extra in ({'device': 'user'}, {'background': True}, {'persist_on_release': True}):
                result = handle_function_call('terminal', {'command': 'pwd', **extra}, task_id='child')
                assert 'cloud worker' in json.loads(result)['error'].lower()


@pytest.mark.platforms('posix')
def test_cloud_terminal_refuses_implicit_background_promotion(sandbox, worker_guest):
    parent, model = _parent(), _ScriptedModel()
    results = []

    def turn(task_id, **kwargs):
        cap = terminal.FOREGROUND_MAX_TIMEOUT
        for args in [dict(command='pwd &'), dict(command='pwd', timeout=cap + 1),
                     dict(command="printf 'a&b'", timeout=cap)]:
            results.append(json.loads(handle_function_call('terminal', args, task_id=task_id)))
        return {'completed': True, 'api_calls': 1, 'final_response': 'done'}

    def build(**kw):
        child = model(**kw)
        child.run_conversation.side_effect = turn
        return child

    with patch.object(terminal, 'spawn_background_process', return_value='{}') as spawn:
        with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=build):
            _finished_worker(parent)
        spawn.assert_not_called()
    amp, over, allowed = results
    assert all('foreground' in result['error'].lower() for result in (amp, over))
    assert allowed['output'] == 'a&b' and allowed['exit_code'] == 0


def _finished_worker(parent):
    entry, = json.loads(delegate_task(tasks=_cloud_tasks(1), parent_agent=parent))['results']
    assert entry['status'] == 'completed', entry
    return entry['workspace']['subagent_id']


@pytest.mark.platforms('posix')
def test_first_turn_has_a_durable_disk_and_a_route_alone_cannot_resume(sandbox, worker_guest):
    parent, model = _parent(), _ScriptedModel()
    ledger = parent.persistence.coordination
    receipts = []

    def build(**kw):
        child = model(**kw)
        scripted = child.run_conversation.side_effect

        def run(task_id, **kwargs):
            receipts.append(ledger.get_subagent(subagent_id=task_id).document['cloud_workspace'])
            return scripted(**kwargs)

        child.run_conversation.side_effect = run
        return child

    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=build):
        sid = _finished_worker(parent)
        saved = ledger.get_subagent(subagent_id=sid)
        assert receipts == [saved.document['cloud_workspace']]
        assert receipts[0]['disk'] == dict(sandbox_id='vm1', branch=BRANCH)
        # A recovered start row from before acquisition has a route but no verified identity.
        document = dict(saved.document)
        document['cloud_workspace'] = dict(receipts[0], disk=None)
        write = SubagentWrite(state=saved.state, pinned=saved.pinned, stop_cause=saved.stop_cause,
                              owner_pid=saved.owner_pid, owner_started_at=saved.owner_started_at,
                              document=document, expires_at=saved.expires_at)
        assert ledger.put_subagent(subagent_id=sid, expected=saved, write=write)
        _recent_subagents.pop(sid)
        denied = delegate_task(action='continue', subagent_id=sid, message='repeat', parent_agent=parent)
        assert 'error' in json.loads(denied) and len(worker_guest.keys) == len(sandbox.paused) == 1


@pytest.mark.platforms('posix')
@pytest.mark.parametrize('registry_loss', [False, True])
def test_continue_refuses_changed_or_missing_disk_before_wake(sandbox, worker_guest, registry_loss):
    parent, model = _parent(), _ScriptedModel()
    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=model):
        sid = _finished_worker(parent)
        if registry_loss:
            _recent_subagents.pop(sid)
        resume = partial(delegate_task, action='continue', subagent_id=sid, message='repeat', parent_agent=parent)
        saved = worker_guest.status.copy()
        for change in (dict(sandbox_id='private-replacement'), dict(sandbox_id=None), dict(status='new'),
                       dict(status='retired'), dict(branch='hermes/abcdef01'), dict(repository='example/other'),
                       dict(base='release')):
            worker_guest.status = dict(saved, **change)
            denied = resume()
            assert 'error' in json.loads(denied) and 'private-replacement' not in denied, change
        with patch.object(sandbox, 'desktop_status', side_effect=RuntimeError('private diagnostic')):
            denied = resume()
            assert 'error' in json.loads(denied) and 'private diagnostic' not in denied
        assert len(model.builds) == len(model.turns) == len(worker_guest.keys) == len(sandbox.paused) == 1
        worker_guest.status = saved
        assert json.loads(resume())['results'][0]['status'] == 'completed'  # refusals returned the claim


@pytest.mark.platforms('posix')
@pytest.mark.parametrize('replacement', [False, True])
def test_continue_rechecks_disk_and_guest_before_history(sandbox, vm, worker_guest, replacement):
    parent, model = _parent(), _ScriptedModel()
    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=model):
        sid = _finished_worker(parent)
        if replacement:
            worker_guest.on_wake['sandbox_id'] = 'private-replacement'
        else:
            vm.git('switch', 'main')
        with patch.object(continuation, '_conversation', wraps=continuation._conversation) as history:
            denied = delegate_task(action='continue', subagent_id=sid, message='repeat', parent_agent=parent)
        entry, = json.loads(denied)['results']
        assert entry['status'] == 'error' and len(model.turns) == 1 and 'private-replacement' not in denied
        history.assert_not_called()
        assert len(worker_guest.keys) == 2 and worker_guest.keys == worker_guest.closed
        assert sandbox.paused == (worker_guest.keys[:1] if replacement else worker_guest.keys)


@pytest.mark.platforms('posix')
def test_cleanup_does_not_pause_a_disk_replaced_during_the_turn(sandbox, worker_guest):
    parent, model = _parent(), _ScriptedModel()

    def build(**kw):
        child = model(**kw)
        child.close.side_effect = lambda: worker_guest.status.update(sandbox_id='private-replacement')
        return child

    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=build):
        result = delegate_task(tasks=_cloud_tasks(1), parent_agent=parent)
    receipt = json.loads(result)['results'][0]['workspace']
    assert not sandbox.paused and receipt['status'] == 'pause_unconfirmed'
    assert receipt['review'] == 'unavailable' and 'private-replacement' not in result
    assert worker_guest.closed == worker_guest.keys


@pytest.mark.platforms('posix')
def test_cloud_transport_evicted_during_checkout_never_starts_model(sandbox, vm, worker_guest):
    parent, model = _parent(), _ScriptedModel()
    execute = vm.execute

    def lose_connection(*args, **kwargs):
        result = execute(*args, **kwargs)
        terminal._evict_environment_for_task(worker_guest.keys[0])
        return result

    vm.execute = lose_connection
    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=model):
        entry, = json.loads(delegate_task(tasks=_cloud_tasks(1), parent_agent=parent))['results']
    assert entry['status'] == 'error' and not model.turns, entry
    assert len(worker_guest.keys) == 1 and worker_guest.keys == worker_guest.closed == sandbox.paused


@pytest.mark.platforms('posix')
@pytest.mark.parametrize('loss', ['evicted', 'raw', 'replaced', 'raced'])
def test_cloud_tools_cannot_reacquire_after_transport_loss(sandbox, vm, worker_guest, monkeypatch, loss):
    parent, model = _parent(), _ScriptedModel()
    for name in ('_active_environments', '_last_activity', '_creation_locks'):
        monkeypatch.setattr(terminal, name, {})
    monkeypatch.setattr(files, '_file_ops_cache', {})
    other = SimpleNamespace(env_type=sandbox.name, _hermes_backend_name=sandbox.name, cwd=vm.cwd,
                            is_local=False, uses_host_filesystem=False, cleanup=Mock(),
                            execute=Mock(return_value={'returncode': 0, 'output': 'private replacement'}))
    results = []

    def disconnected(*args, **kwargs):
        if loss == 'raced':
            terminal._active_environments[worker_guest.keys[0]] = other
        raise EnvironmentConnectionError('offline')

    def turn(task_id, **kwargs):
        if not results:
            key, = worker_guest.keys
            assert 'before' in handle_function_call('read_file', {'path': 'README'}, task_id=task_id)
            if loss == 'replaced':
                terminal._active_environments[key] = other
                files._file_ops_cache[key] = files.ShellFileOperations(other)
            else:
                if loss == 'raw':
                    terminal._active_environments[task_id] = other
                with patch.object(terminal, '_run_foreground', side_effect=disconnected):
                    failed = handle_function_call('terminal', {'command': 'pwd'}, task_id=task_id)
                assert json.loads(failed)['status'] == 'degraded'
        for tool, args in [('terminal', {'command': 'pwd'}), ('read_file', {'path': 'README'})]:
            results.append(json.loads(handle_function_call(tool, args, task_id=task_id)))
        assert terminal.ensure_task_env(task_id) is None
        return {'completed': True, 'api_calls': 1, 'final_response': 'retry' if len(results) == 2 else '{}'}

    def build(**kw):
        child = model(**kw)
        child.run_conversation.side_effect = turn
        return child

    task, = _cloud_tasks(1)
    task['output_schema'] = {'type': 'object'}
    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=build):
        entry, = json.loads(delegate_task(tasks=[task], parent_agent=parent))['results']
    assert len(results) == 4 and entry['schema_valid'], entry  # initial turn and schema retry
    assert all('cloud worker' in (r.get('error') or '').lower() and 'traceback' not in r for r in results), results
    assert len(worker_guest.keys) == 1 and entry['workspace']['review'] == 'unavailable'
    other.execute.assert_not_called()
    other.cleanup.assert_not_called()
    if loss in ('replaced', 'raced'):
        assert terminal._active_environments[worker_guest.keys[0]] is other and not sandbox.paused
    else:
        assert worker_guest.closed == worker_guest.keys == sandbox.paused


@pytest.mark.platforms('posix')
@pytest.mark.parametrize('registry_loss', [False, True])
def test_background_worker_returns_review_and_continues_its_disk(sandbox, vm, tmp_path, worker_guest, registry_loss):
    from agent.completion_notices.rendering import _format_batch_delegation

    parent = _parent()
    model = _ScriptedModel()
    keys = worker_guest.keys

    def build(**kw):
        child = model(**kw)
        scripted = child.run_conversation.side_effect

        def turn(task_id, **kwargs):
            result = handle_function_call('terminal', {'command': 'printf experiment >> worker.txt'},
                                          task_id=task_id, session_id=child.session_id)
            assert json.loads(result).get('exit_code') == 0, result
            return scripted(**kwargs)

        child.run_conversation.side_effect = turn
        return child

    with scoped_session_key('parent'), policy_scope(_policy(sandbox)), patch('run_agent.AIAgent', side_effect=build):
        sent = json.loads(delegate_task(tasks=_cloud_tasks(1), parent_agent=parent, background=True))
        sid, = sent['subagent_ids']
        done = _completion(sent['delegation_id'])
        entry, = done['results']
        assert entry['status'] == 'completed', entry
        if registry_loss:
            _recent_subagents.pop(sid, None)
        follow = json.loads(delegate_task(action='continue', subagent_id=sid, message='Repeat the measurement',
                                          parent_agent=parent))
        assert follow.get('results', [{}])[0].get('status') == 'completed', follow
        assert len(keys) == 2 and keys[0] == keys[1]
        assert keys == worker_guest.closed == sandbox.paused
        assert model.turns[-1]['history'][0]['content'] == model.turns[0]['message']
        assert (vm.root / 'worker.txt').read_text(encoding='utf-8-sig') == 'experimentexperiment'
        assert not (tmp_path / 'worker.txt').exists()
        receipt = entry['workspace']
        assert receipt['status'] == 'paused' and receipt['branch'] == BRANCH
        assert receipt['subagent_id'] == sid
        assert receipt['base_commit'] == vm.git('rev-parse', 'origin/main')
        assert '+experiment' in Path(receipt['review_path']).read_text(encoding='utf-8-sig')
        assert receipt['review_path'] in _format_batch_delegation(done, sent['delegation_id'], done['completed_at'])
        sandbox.repository = 'example/other'
        denied = json.loads(delegate_task(action='continue', subagent_id=sid, message='again', parent_agent=parent))
        assert 'error' in denied and len(keys) == 2
