"""Actual gateway ticket, real T3 daemon and headless React renderer, no external provider."""
import asyncio
import json
import sys

import pytest

from tests.fakes.fake_llm_provider import FakeLLMServer, Text, ToolCall
from tests.fixtures.child_env import hermes_child_env
from tests.gateway.orchestration.test_native import _configure, _desktop
from tests.gateway.test_unified_gateway_native_live import (
    _CHILD_ENV_KEYS, ROOT, daemon, ok, planned_stop, rpc,
)
from tests.waiting import async_wait_until

pytest_plugins = ('tests.gateway.orchestration.test_t3_live',)


async def _renderer(ws, parent, root):
    lock = asyncio.Lock()
    actions = []

    async def transport(reader, writer):
        try:
            data = json.loads(await reader.readline())
            assert data['connection'] == 'local' and data['profile'] == 'default'
            assert data['method'] == 'session.t3' and data['params']['session_id'] == parent
            assert data['params']['profile'] == 'default'
            async with lock:
                reply = await rpc(ws, 'session.t3', **data['params'])
                actions.append((data['params']['action'], 'result' in reply))
            writer.write(json.dumps(reply).encode())
            await writer.drain()
        finally:
            writer.close()

    path = root / 'ui.sock'
    async with await asyncio.start_unix_server(transport, path):
        env = hermes_child_env(_CHILD_ENV_KEYS, HOME=str(root), TMPDIR=str(root), HERMES_PYTHON=sys.executable,
                               T3_TEST_SOCKET=str(path), T3_TEST_PARENT=parent)
        proc = await asyncio.create_subprocess_exec('node_modules/.bin/vitest', 'run', '--project=ui', '--no-color',
                 'src/app/fork/work-threads/t3-live.test.tsx', cwd=ROOT / 'apps/desktop', env=env,
                 stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.STDOUT)
        try:
            output, _ = await asyncio.wait_for(proc.communicate(), timeout=130)
        finally:
            if proc.returncode is None:
                proc.terminate()
                await proc.wait()
        assert proc.returncode == 0 and b'1 passed' in output and b'1 skipped' not in output, (actions, output[-1600:])
        assert [action for action, ok in actions if ok and action not in ('catalog', 'open', 'list')] == [
            'start', 'answer', 'queue', 'steer', 'queue', 'stop', 'resume', 'snooze', 'deny']


@pytest.mark.spawns_gateway_lookalike
@pytest.mark.platforms('linux')
@pytest.mark.asyncio
async def test_inbox_from_real_bot_chat_through_renderer_then_reboot(server):
    home, user = server.root / 'hermes', server.root / 'operator'
    user.mkdir()
    args = dict(action='start', title='Renderer task', task='ASK_TOOL', provider='codex', model='fixture', effort='high')
    with FakeLLMServer([ToolCall('work_thread', args), Text('Started.')]) as primary:
        _configure(home, primary)
        await server.pair(home)
        env = hermes_child_env(_CHILD_ENV_KEYS, HOME=str(user), USERPROFILE=str(user), HERMES_HOME=str(home),
                               PYTHONPATH=str(ROOT), OPENAI_API_KEY='loopback-only', OPENAI_BASE_URL=primary.base_url)
        with daemon(home, env, 'first.log') as (proc, desc, _):
            async with _desktop(home, desc) as ws:
                await ok(ws, 'client.capabilities', desktop_local=True)
                chat = await ok(ws, 'session.create', source='gui', title='Bot Chat', hidden=True,
                                follow_profile_config=True, request_id='first-open', profile='default')
                parent = dict(profile='default', session_id=chat['session_id'])
                await ok(ws, 'prompt.submit', **parent, submission_id='ask', text='Review in T3 using fixture high')
                await async_wait_until(lambda: len(primary.main_requests()) >= 2, timeout=40, what='admission')
                row, = (await ok(ws, 'session.t3', **parent, action='list'))['threads']
                assert not (await ok(ws, 'session.work_threads', **parent))['threads']
                await _renderer(ws, chat['session_id'], server.root)
                assert not list(server.root.glob('data/worktrees/**/allowed.txt'))
                before = (await ok(ws, 'session.t3', **parent, action='list'))['threads']
                assert len(before) == 2 and len({t['workspace'] for t in before}) == 2
                assert all(t['state'] == 'completed' for t in before)
                assert [t['title'] for t in before if t['snoozed']] == ['Question']

                async def completion():
                    messages = (await ok(ws, 'session.resume', **parent))['messages']
                    return [m for m in messages if 'Renderer task · completed' in str(m)]

                assert len(await async_wait_until(completion, timeout=35, interval=.5, what='origin note')) == 1
            assert planned_stop(home, proc, desc) == 0
        with daemon(home, env, 'second.log') as (proc, desc, _):
            async with _desktop(home, desc) as ws:
                assert 'error' in await rpc(ws, 'session.t3', **parent, action='list')
                await ok(ws, 'client.capabilities', desktop_local=True)
                after = (await ok(ws, 'session.t3', **parent, action='list'))['threads']
                assert [(t['thread_id'], t['run_id']) for t in after] == [(t['thread_id'], t['run_id']) for t in before]
                item, = [t for t in after if t['title'] == 'Renderer task']
                assert item['thread_id'] == row['thread_id'] and item['run_id'] == row['run_id']
                assert item['state'] == 'completed' and len(primary.main_requests()) == 2
            assert planned_stop(home, proc, desc) == 0
