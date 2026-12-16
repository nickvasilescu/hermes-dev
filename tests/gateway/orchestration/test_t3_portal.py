"""Live T3 with real disposable gateway owners, fake provider and no external inference."""
import asyncio
from pathlib import Path

import pytest

from tests.gateway.orchestration.test_threads import issue_live as issue, rpc
from tests.waiting import async_wait_until

pytest_plugins = ('tests.gateway.orchestration.test_threads', 'tests.gateway.orchestration.test_t3_live')
pytestmark = [pytest.mark.asyncio, pytest.mark.platforms('linux')]


async def test_no_fallback_or_automatic_migration(host):
    result, = await issue(host, dict(action='start', title='No fallback', task='Build it'))
    assert result.get('error') == 'setup_required'
    assert set(host.owner.authority.sessions) == {host.parent}


async def test_combined(host, server):
    from gateway.orchestration.monitor import reconcile
    from gateway.orchestration.t3.transport import Client, Settings

    await server.pair(host.root)
    auth = host.owner.authority

    async def portal(action, **fields):
        return await rpc(host.owner, 'session.t3', session_id=host.parent, environment=server.environment,
                         action=action, **fields)

    async def wait(thread, state):
        async def match():
            card = (await portal('open', thread_id=thread))['thread']
            return card if card['state'] == state else None
        return await async_wait_until(match, timeout=20, what=state)

    catalog = await portal('catalog')
    assert catalog['environment'] == server.environment and catalog['protocol'] == 2
    assert catalog['choices'] == [dict(provider='codex', model='fixture', driver='codex', effort='high')]
    args = dict(project=server.project_id, workspace='worktree', provider='codex', model='fixture', effort='high')
    start = dict(action='start', title='First', task='ASK_TOOL', **args)
    a, duplicate = await issue(host, start, start)
    assert a['thread_id'] == duplicate['thread_id'] and duplicate['existing']
    b = await portal('start', title='Second', task='ASK_TOOL', command_id='second', **args)
    one, two = a['thread_id'], b['thread_id']
    assert one != two and {one, two}.isdisjoint(auth.sessions)
    first, second = await asyncio.gather(wait(one, 'blocked'), wait(two, 'blocked'))
    assert first['workspace'] != second['workspace']
    assert len((await portal('list'))['threads']) == 2
    fields = dict(thread_id=one, run_id=first['run_id'], request_id=first['requests'][0]['id'], command_id='deny')
    for conn, overrides in [(host.connect(relayed=True), {}), (host.owner, dict(run_id='stale')),
                            (host.owner, dict(environment='replaced')),
                            (host.owner, dict(request_id=second['requests'][0]['id']))]:
        result = await conn.dispatch(dict(id=1, method='session.t3', params={**fields, 'environment': server.environment, **overrides,
                                     'session_id': host.parent, 'action': 'approve'}))
        assert 'error' in result
    await portal('deny', **fields)
    await portal('approve', thread_id=two, run_id=second['run_id'], request_id=second['requests'][0]['id'], command_id='approve')
    rejected, accepted = await asyncio.gather(wait(one, 'completed'), wait(two, 'completed'))
    assert not (Path(rejected['workspace']) / 'allowed.txt').exists()
    assert (Path(accepted['workspace']) / 'allowed.txt').read_text() == 'permitted\n'
    assert any(row['text'] == 'Written' for row in accepted['items'])
    async def checkpoint():
        reply = await host.owner.dispatch(dict(id=5, method='session.t3', params=dict(session_id=host.parent,
                    action='diff', thread_id=two, run_id=accepted['run_id'], environment=server.environment)))
        return 'allowed.txt' in reply.get('result', {}).get('diff', '')

    await async_wait_until(checkpoint, timeout=10, what='T3 checkpoint diff')
    await reconcile(auth)
    await reconcile(auth)
    async def noted():
        messages = (await rpc(host.owner, 'session.resume', session_id=host.parent))['messages']
        return messages if 'First · completed' in str(messages) else None

    messages = await async_wait_until(noted, timeout=5, what='Bot Chat completion note')
    assert isinstance(messages, list)
    assert len([m for m in messages if 'First · completed' in str(m)]) == 1
    assert 'Second' not in str(messages)
    await portal('queue', thread_id=two, task='WAIT_HERE', command_id='wait', run_id=accepted['run_id'])
    running = await wait(two, 'running')
    await portal('stop', thread_id=two, run_id=running['run_id'], command_id='stop')
    await wait(two, 'interrupted')
    await portal('settle', thread_id=one, run_id=rejected['run_id'], command_id='file')
    async with Client(Settings.load(host.root)) as client:
        before = (await client.snapshot(one))['projection']
    await asyncio.to_thread(server.stop)
    await asyncio.to_thread(server.start)
    async with Client(Settings.load(host.root)) as client:
        assert (await client.events('thread.run_settled', 'old-boot.3'))['truncated']
        threads = await client.call('t3_thread_list', allProjects=True)
        assert {one, two} <= {t['threadId'] for t in threads['threads']}
        after = (await client.snapshot(one))['projection']
        provider, = after['providerThreads']
        assert provider['nativeThreadRef'] == before['providerThreads'][0]['nativeThreadRef']
        assert provider['id'] == after['thread']['activeProviderThreadId'] == after['runs'][0]['providerThreadId']
        assert provider['providerSessionId'] == before['providerThreads'][0]['providerSessionId']
        # A restart discards process state, not the provider's durable thread.
        assert not after['providerSessions']
    assert (await wait(one, 'completed'))['settled']
    assert (await wait(two, 'interrupted'))['run_id'] == running['run_id']
    await reconcile(auth)
    messages = (await rpc(host.owner, 'session.resume', session_id=host.parent))['messages']
    assert len([m for m in messages if 'First · completed' in str(m)]) == 1
    assert 'Second' not in str(messages)
    # A direct Desktop follow-up stays in Desktop; it is not a Bot Chat run.
    await portal('unsettle', thread_id=one, run_id=first['run_id'], command_id='reopen')
    await portal('queue', thread_id=one, task='Desktop only', run_id=first['run_id'], command_id='desktop-only')
    latest = await wait(one, 'completed')
    assert latest['run_id'] != first['run_id']
    async with Client(Settings.load(host.root)) as client:
        resumed = (await client.snapshot(one))['projection']
        assert [p['nativeThreadRef'] for p in resumed['providerThreads']] == [provider['nativeThreadRef']]
    listed, opened = await issue(host, dict(action='list'), dict(action='open', thread_id=one), request='new-list')
    assert listed['threads'] == [] and opened.get('error') == 'stale_generation'
    await reconcile(auth)
    assert len([m for m in await noted() if 'First · completed' in str(m)]) == 1
    saved = (host.root / 't3-links.json').read_text()
    assert all(text not in saved for text in ('ASK_TOOL', 'WAIT_HERE', 'Written', 'Denied'))


async def test_steer_and_queue_are_distinct_and_not_replayed(host, server):
    await server.pair(host.root)

    async def portal(action, **fields):
        return await rpc(host.owner, 'session.t3', session_id=host.parent, environment=server.environment,
                         action=action, **fields)

    task = await portal('start', title='Planning', task='WAIT_HERE', command_id='plan',
                        provider='codex', model='fixture', effort='high')
    thread = task['thread_id']

    async def wait(state, queued):
        async def match():
            view = (await portal('open', thread_id=thread))['thread']
            if state == 'running' and not view['steerable']:
                return None
            return view if view['state'] == state and view['continuable'] and view['queued'] == queued else None
        return await async_wait_until(match, timeout=20, interval=.25, what=state)

    original = await wait('running', 0)
    target = dict(thread_id=thread, run_id=original['run_id'])
    queued = await portal('queue', **target, command_id='follow', task='Follow up')
    assert queued['run_id'] != original['run_id']
    assert (await portal('queue', **target, command_id='follow', task='Follow up'))['existing']
    assert (await wait('running', 1))['run_id'] == original['run_id']
    for task_text in ('/compact', '  /stop'):
        result = await host.owner.dispatch(dict(id=1, method='session.t3', params=dict(
            **target, environment=server.environment, session_id=host.parent, action='steer',
            command_id=task_text.strip(), task=task_text)))
        assert result['error']['data']['reason'] == 'invalid_params'
    steered = await portal('steer', **target, command_id='steer', task='FINISH_NOW')
    assert steered['run_id'] == original['run_id']
    final = await wait('completed', 0)
    assert final['run_id'] == queued['run_id']
    assert [i['text'] for i in final['items'] if i['kind'] == 'assistant_message'] == ['Steered', 'Fixture response']
    # A filing request cannot settle a later result even if it arrived between
    # the gateway read and the T3 command.
    from gateway.orchestration.t3.links import Origin
    from gateway.orchestration.t3.portal import _mutate
    from gateway.orchestration.t3.transport import Client, Refused, Settings
    from tui_gateway.contracts.canonical_sessions import T3Params

    stale = T3Params.model_validate(dict(**target, action='settle', session_id=host.parent))
    async with Client(Settings.load(host.root)) as client:
        with pytest.raises(Refused):
            await _mutate(client, stale, {}, dict(original, state='completed'), 'stale-settle', Origin('desktop'))
    assert not (await portal('open', thread_id=thread))['thread']['settled']


async def test_stop_holds_queue_until_explicit_release_and_never_retargets(host, server):
    from gateway.orchestration.t3.links import Origin
    from gateway.orchestration.t3.portal import _mutate
    from gateway.orchestration.t3.transport import Client, Refused, Settings
    from tui_gateway.contracts.canonical_sessions import T3Params

    await server.pair(host.root)
    route = dict(session_id=host.parent, environment=server.environment)

    async def portal(action, **fields):
        return await rpc(host.owner, 'session.t3', **route, action=action, **fields)

    first = await portal('start', title='Held', task='WAIT_HERE', command_id='hold',
                         provider='codex', model='fixture', effort='high')
    thread = first['thread_id']

    async def ready(run):
        view = (await portal('open', thread_id=thread))['thread']
        return view if view['run_id'] == run and view['steerable'] else None

    original = await async_wait_until(lambda: ready(first['run_id']), timeout=20, what='first running turn')
    assert isinstance(original, dict)
    target = dict(thread_id=thread, run_id=original['run_id'])
    next_run = await portal('queue', **target, command_id='later', task='WAIT_HERE again')
    await portal('stop', **target, command_id='pause')

    async def held():
        view = (await portal('open', thread_id=thread))['thread']
        return view if view['run_id'] == next_run['run_id'] else None

    waiting = await async_wait_until(held, timeout=20, what='stopped with pending work')
    assert isinstance(waiting, dict)
    assert waiting['state'] == 'held' and waiting['queued'] == 1 and waiting['resumable']
    await portal('resume', thread_id=thread, run_id=waiting['run_id'], command_id='release')
    await async_wait_until(lambda: ready(waiting['run_id']), timeout=20, what='exact queued turn')
    # Simulate a stale snapshot between the gateway preflight and server dispatch.
    async with Client(Settings.load(host.root)) as client:
        stale = T3Params.model_validate(dict(**route, **target, action='stop'))
        with pytest.raises(Refused):
            await _mutate(client, stale, {}, original, 'stale-stop', Origin('desktop'))
        projection = (await client.snapshot(thread))['projection']
        assert [(r['id'], r['status']) for r in projection['runs']] == [
            (first['run_id'], 'interrupted'), (waiting['run_id'], 'running')]
    await portal('stop', thread_id=thread, run_id=waiting['run_id'], command_id='finish')
