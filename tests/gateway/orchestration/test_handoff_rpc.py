"""No provider inference, user screen or profile. Exercise real owner/admission/response paths."""
import asyncio

import aiohttp
from aiohttp import web
from aiohttp.test_utils import TestServer
import pytest
import pytest_asyncio

from tests.gateway.orchestration.test_threads import issue, rpc
from tests.waiting import async_wait_until

pytest_plugins = ('tests.gateway.orchestration.test_threads', 'tests.gateway.orchestration.test_t3_live')
pytestmark = [pytest.mark.asyncio, pytest.mark.platforms('linux')]


async def test_personal_private(host):
    task = asyncio.create_task(issue(host, dict(action='computer', step='private')))
    async def peek():
        return (await rpc(host.owner, 'session.computer', session_id=host.parent, action='view')).get('card')
    card = await async_wait_until(peek, timeout=5, what='private refusal')
    assert card['status'] == 'unsupported' and not card['computer']
    params = dict(session_id=host.parent, action='skip', id=card['id'])
    for conn, change in [(host.connect(relayed=True), {}), (host.owner, dict(action='take')),
                         (host.owner, dict(id='stale')), (host.owner, dict(action='done'))]:
        assert 'error' in await conn.dispatch(dict(id=4, method='session.computer', params={**params, **change}))
    await rpc(host.owner, 'session.computer', **params)
    result, = await task
    assert result['status'] == 'skipped' and 'Do not retry' in result['instruction']
    assert 'error' in await host.owner.dispatch(dict(id=5, method='session.computer', params=params))

@pytest.mark.parametrize('outcome', ['skip', 'done'])
async def test_real_thread(host, server, lab, outcome):
    await server.pair(host.root)
    info = await rpc(host.owner, 'session.t3', session_id=host.parent, action='catalog')
    route = {'environment': info['environment']} if 'environment' in info else {}
    async def portal(action, **fields):
        return await rpc(host.owner, 'session.t3', session_id=host.parent, action=action, **route, **fields)
    result = await portal('start', command_id='new', title='Synthetic', task='ASK_DESK', project=server.project_id,
                          workspace='worktree', provider='codex', model='fixture', effort='high')
    thread = result['thread_id']
    async def wait(state):
        async def match():
            card = (await portal('open', thread_id=thread))['thread']
            return card if card['state'] == state else None
        return await async_wait_until(match, timeout=12, what=state)
    card = await wait('blocked')
    request, = card['requests']
    assert request['kind'] == 'computer', request
    target = dict(session_id=host.parent, thread_id=thread, run_id=card['run_id'], request_id=request['id'], binding=request['binding'])
    async def act(action, **args):
        return await rpc(host.owner, 'session.computer', **target, action=action, **args)
    view = (await act('view'))['card']
    for change in [dict(binding='wrong'), dict(run_id='stale'), dict(request_id='wrong'), dict(thread_id='wrong')]:
        params = {**target, **change, 'action': 'skip', 'id': view['id']}
        assert 'error' in await host.owner.dispatch(dict(id=1, method='session.computer', params=params))
    bypass = dict(**{k:v for k,v in target.items() if k != 'binding'}, **route, action='answer', answers={'choice': 'Returned'}, command_id='bypass')
    assert 'error' in await host.owner.dispatch(dict(id=1, method='session.t3', params=bypass))
    if outcome == 'done':
        await drive(lab, act, view)
    else:
        await act('skip', id=view['id'])
    final = await wait('completed')
    assert final['run_id'] == card['run_id']
    label = 'Returned' if outcome == 'done' else 'Skipped'
    assert any('Handback: ' + label in item['text'] for item in final['items'])

def packet(kind, body):
    return b'NSL1\x01' + bytes([kind]) + bytes(10) + len(body).to_bytes(4, 'big') + body


@pytest_asyncio.fixture
async def lab(host, tmp_path, monkeypatch):
    from gateway.orchestration.handoff.broker import Gate
    from gateway.orchestration.handoff.relay import Relay, local_stream, viewer_app
    from gateway.orchestration.handoff.transport import LocalBroker, admin_app
    import tempfile
    from pathlib import Path

    checks, inputs = [], []
    async def verify(step):
        checks.append(step)
        return inputs == [3]

    async def screen(request):
        assert request.query_string in ('view=1', 'take=1')
        assert 'bearer.synthetic' in request.headers['Sec-WebSocket-Protocol']
        socket = web.WebSocketResponse(protocols=['nsl1'])
        await socket.prepare(request)
        await socket.send_bytes(packet(1, b'synthetic'))
        async for message in socket:
            inputs.append(message.data[20])
        return socket

    origin = web.Application()
    origin.router.add_get('/stream', screen)
    async with TestServer(origin) as fake, aiohttp.ClientSession() as browser:
        upstream = local_stream(fake.port, 'synthetic')
        gate = Gate('lab', lambda: True, tmp_path / 'lease')
        relay = Relay(gate, '', verify, upstream, lambda scope: True)
        app = viewer_app(relay)
        async with TestServer(app) as public:
            relay.origin = str(public.make_url('/'))
            with tempfile.TemporaryDirectory(dir=tmp_path.parents[1]) as directory:
                path = Path(directory) / 's'
                runner = web.AppRunner(admin_app(relay))
                await runner.setup()
                try:
                    await web.UnixSite(runner, str(path)).start()
                    broker = LocalBroker(path, 'lab', relay.origin, lambda scope: True)
                    monkeypatch.setattr('gateway.orchestration.handoff.control.configured', lambda: broker)
                    yield browser, public, inputs, checks
                finally:
                    await runner.cleanup()


async def drive(lab, act, view):
    browser, public, inputs, checks = lab
    async def connect(stream, mode):
        assert stream['streamUrl'] == str(public.make_url('/'))
        return await browser.ws_connect(public.make_url('/stream?' + mode + '=1'),
                                        protocols=['nsl1', 'bearer.' + stream['grant']])
    watch = (await act('watch', id=view['id']))['stream']
    with pytest.raises(aiohttp.WSServerHandshakeError):
        await connect(watch, 'take')
    viewer = await connect(watch, 'view')
    assert await viewer.receive_bytes(timeout=2) == packet(1, b'synthetic')
    await viewer.close()
    taken = (await act('take', id=view['id']))['stream']
    controller = await connect(taken, 'take')
    assert await controller.receive_bytes(timeout=2) == packet(1, b'synthetic')
    await controller.send_bytes(packet(3, bytes([3]) + bytes(15)))
    await async_wait_until(lambda: inputs == [3], timeout=2, what='synthetic pointer')
    async def close():
        await controller.receive(timeout=5)
        await controller.close()
    closed = asyncio.create_task(close())
    result = await act('done', id=view['id'])
    await closed
    assert result['card']['status'] == 'done' and checks == ['layout']


async def test_personal_done(host, lab):
    task = asyncio.create_task(issue(host, dict(action='computer', step='layout')))
    async def act(action, **args):
        return await rpc(host.owner, 'session.computer', session_id=host.parent, action=action, **args)
    async def peek():
        return (await act('view')).get('card')
    card = await async_wait_until(peek, timeout=5, what='pending request')
    await drive(lab, act, card)
    result, = await task
    assert result['status'] == 'done' and 'not confirmed' in result['instruction']
    assert set(result) == {'instruction', 'status'}
