"""Exercise real target bindings, owner controls and off-turn safety, with no paid compute."""
import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from agent import terminal_env_registry as registry
from gateway.session_authorities import owner_scope
from hermes_cli import projects_db
from gateway.orchestration.monitor import reconcile
from gateway.session_persistence import authority_persistence
from gateway.session_policy import restore_policy
from tests.gateway.orchestration.test_threads import issue, rpc, start
from tests.gateway.workspace.test_routing import Sandbox
from tests.waiting import async_wait_until
from tools.work_threads import inject

pytest_plugins = ('tests.gateway.orchestration.test_threads',)


def test_bot_chat_injection_is_reversible_and_scoped():
    agent = SimpleNamespace(_session_title_hint='Bot Chat', work_thread_callback=lambda args: None)
    tools, names = [], set()
    for _ in range(2):
        inject(agent, tools, names)
    assert len(tools) == 1 and names == {'work_thread'}
    agent.work_thread_callback = None
    inject(agent, tools, names)
    assert not tools and not names
    agent._session_title_hint = 'Normal work'
    agent.work_thread_callback = lambda args: None
    inject(agent, tools, names)
    assert not tools and not names


@pytest.fixture
def repo(tmp_path):
    subprocess.run(['git', 'init', '-q', str(tmp_path)], check=True)
    subprocess.run(['git', '-c', 'user.email=test@example.invalid', '-c', 'user.name=Test', 'commit',
                    '--allow-empty', '-qm', 'base'], cwd=tmp_path, check=True)
    return tmp_path


@pytest.mark.asyncio
async def test_two_independent_linked_checkouts_are_visible_and_controllable(host, repo):
    first, second = await issue(host, start(host, workspace='worktree'),
                                start(host, title='Other variant', workspace='worktree'))
    assert 'session_id' in first and 'session_id' in second, (first, second)
    a, b = first['session_id'], second['session_id']
    db = authority_persistence(host.target)
    paths = {Path(restore_policy(db.bindings.receipt(sid).policy).cwd) for sid in (a, b)}
    assert len(paths) == 2 and all(p.parent == repo / '.worktrees' and (p / '.git').is_file() for p in paths)
    await async_wait_until(lambda: {a, b} <= host.target.executing.keys(), timeout=5, what='two active checkouts')
    found, status, stopped = await issue(host, dict(action='find', profile='superserve', title='variant'),
                                        dict(action='status', session_id=b), dict(action='stop', session_id=a),
                                        request='control')
    assert [row['session_id'] for row in found['threads']] == [b]
    assert status['status'] == 'started' and stopped['stop_requested']
    assert b in host.target.executing
    host.release.set()


@pytest.mark.asyncio
async def test_budgeted_cloud_respects_mapping_and_pauses_the_exact_route(host, tmp_path, monkeypatch):
    sandbox = Sandbox(str(tmp_path))
    monkeypatch.setitem(registry._registry._providers, sandbox.name, sandbox)
    (Path(host.target.profile_id) / 'config.yaml').write_text('delegation:\n  cloud_workspace: test-sandbox\n')
    catalog, first = await issue(host, dict(action='catalog'), start(host, workspace='cloud'))
    assert 'session_id' in first, (catalog, first)
    sid = first['session_id']
    policy = restore_policy(authority_persistence(host.target).bindings.receipt(sid).policy)
    assert json.loads(policy.request_json)['execution_repository'] == sandbox.repository
    await async_wait_until(lambda: sid in host.target.executing, timeout=5, what='cloud launch')
    host.release.set()
    await async_wait_until(lambda: not (task := host.target.sessions[sid].task) or task.done(),
                           timeout=10, what='cloud FIFO idle, including teardown')
    await reconcile(host.owner.authority)
    assert len(sandbox.paused) == 1 and sid in sandbox.paused[0], sandbox.paused
    monkeypatch.setattr(sandbox, 'desktop_usage', lambda: dict(backend=sandbox.name, minutes=10, daily_minutes=10))
    new, resume = await issue(host, start(host, title='Over budget', workspace='cloud'),
                              dict(action='continue', session_id=sid, task='Try again'), request='more')
    assert new.get('error') == resume.get('error') == 'workspace_unavailable', (new, resume)


@pytest.mark.asyncio
async def test_steer_is_consumed_once_and_follow_up_keeps_the_same_card(host):
    (first,) = await issue(host, start(host))
    sid = first['session_id']
    await async_wait_until(lambda: sid in host.target.executing, timeout=5, what='worker')
    inputs = []
    agent = SimpleNamespace(steer=lambda text: inputs.append(text) or True)
    host.target.adopted[sid] = (host.target.executing[sid], agent)
    (answer,) = await issue(host, dict(action='steer', task='Use blue', session_id=sid), request='steer')
    assert answer.get('steer') == 'transferred' and 'Use blue' in inputs[0], answer
    await reconcile(host.owner.authority)
    rows = (await rpc(host.owner, 'session.work_threads', session_id=host.parent))['threads']
    assert rows[0]['state'] == 'running'
    host.release.set()
    await async_wait_until(lambda: sid not in host.target.executing, timeout=5, what='worker done')
    await reconcile(host.owner.authority)
    (status,) = await issue(host, dict(action='status', session_id=sid), request='check')
    assert status.get('result') == 'Worker has finished the report.', status
    (continued,) = await issue(host, dict(action='continue', task='Save the result', session_id=sid), request='again')
    assert continued.get('session_id') == sid, continued
    await async_wait_until(lambda: any('Save the result' in e[2] for e in host.events), timeout=5, what='follow-up')
    assert len([e for e in host.events if e[1] == sid]) == 2
    assert len((await rpc(host.owner, 'session.work_threads', session_id=host.parent))['threads']) == 1


@pytest.mark.asyncio
async def test_cloud_only_project_is_reoffered_by_target_without_importing_project(host, tmp_path, monkeypatch):
    root = tmp_path / 'shared'
    root.mkdir()
    with owner_scope(host.owner.authority), projects_db.connect_closing() as db:
        pid = projects_db.create_project(db, name='Shared', primary_path=str(root))
    sandbox = Sandbox(str(root))
    monkeypatch.setitem(registry._registry._providers, sandbox.name, sandbox)
    (Path(host.target.profile_id) / 'config.yaml').write_text('delegation:\n  cloud_workspace: test-sandbox\n')
    (catalog,) = await issue(host, dict(action='catalog'))
    agent = next(a for a in catalog['agents'] if a['profile'] == 'superserve')
    shared = next(p for p in agent['projects'] if p['name'] == 'Shared')
    assert shared['id'] != pid and shared['cloud_only']
    denied, ok = await issue(host, start(host, workspace='worktree', project=shared['id']),
                             start(host, workspace='cloud', project=shared['id']), request='share')
    assert 'error' in denied and 'session_id' in ok, (denied, ok)
    with owner_scope(host.target), projects_db.connect_closing() as db:
        assert projects_db.get_project(db, pid) is None
    host.release.set()
