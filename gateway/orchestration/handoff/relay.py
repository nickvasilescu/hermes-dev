"""Dedicated Linux relay boundary. Never wrap the shared Orgo controller.

The isolated host supplies the sole upstream socket and a non-pixel state
probe. The gateway receives only single-use, role-restricted downstream passes.
"""
import asyncio
from contextlib import asynccontextmanager
import time

import aiohttp
from aiohttp import web

from persistence.core.errors import AuthorityRefusal


def allowed(data, control):
    if len(data) < 20 or data[:5] != b'NSL1\x01' or int.from_bytes(data[16:20], 'big') != len(data) - 20:
        return False
    if data[5] == 2:
        return len(data) == 24
    # Pointer only. No clipboard, paste, key events or text in a choice flow.
    return control and data[5] == 3 and len(data) == 36 and 3 <= data[20] <= 7


class Relay:
    def __init__(self, gate, origin, inspect, upstream, permitted):
        self.gate = gate
        self.computer = gate.computer
        self.origin = origin
        self.inspect = inspect
        self.upstream = upstream
        self.permitted = permitted
        self.mutex = asyncio.Lock()

    def allows(self, scope, step):
        return step in ('layout', 'color') and self.permitted(scope) and self.gate.isolated()

    @asynccontextmanager
    async def automation(self):
        async with self.mutex:
            if self.gate.owner or (self.gate.journal and self.gate.journal.exists()) or not self.gate.isolated():
                raise AuthorityRefusal('busy')
            yield

    async def call(self, row, action):
        gate, owner = self.gate, row['id']
        if row['computer'] != self.computer or row['step'] not in ('layout', 'color'):
            raise AuthorityRefusal('permission_denied')
        try:
            async with asyncio.timeout(6), self.mutex:
                sync = {
                    'reserve': lambda: gate.reserve(owner, row['expires'] - time.time()),
                    'heartbeat': lambda: gate.heartbeat(owner),
                }
                if action in sync:
                    return sync[action]()
                if action in ('take', 'watch'):
                    ticket = await gate.issue(owner, action == 'take')
                    return dict(streamUrl=self.origin, grant=ticket)
                if action not in ('done', 'skipped', 'interrupted'):
                    raise ValueError('unknown')
                await gate.release(owner, action == 'done', lambda: self.inspect(row['step']),
                                   quarantine=action == 'interrupted')
        except (ValueError, OSError, aiohttp.ClientError):
            raise AuthorityRefusal('control_unavailable') from None

    async def stream(self, request):
        gate = self.gate
        control = request.query_string == 'take=1'
        protocols = [v.strip() for v in request.headers.get('Sec-WebSocket-Protocol', '').split(',')]
        if (not control and request.query_string != 'view=1' or len(protocols) != 2 or protocols[0] != 'nsl1'
                or not protocols[1].startswith('bearer.') or not gate.consume(protocols[1][7:], control)):
            raise web.HTTPForbidden()
        task = asyncio.current_task()
        gate.stream = task
        viewer = web.WebSocketResponse(protocols=['nsl1'], max_msg_size=64, heartbeat=5, compress=False)
        try:
            async with asyncio.timeout_at(asyncio.get_running_loop().time() + gate.deadline - time.monotonic()):
                await viewer.prepare(request)
                async with self.upstream(control) as remote:
                    await self._pipe(viewer, remote, task, control)
        finally:
            if gate.stream is task:
                gate.stream = None
                gate.ready = False
            await viewer.close()
        return viewer

    async def _pipe(self, viewer, remote, task, control):
        gate = self.gate

        async def pump(source, target, inbound):
            async for msg in source:
                if gate.stream is not task or not gate.valid(gate.owner) or msg.type != aiohttp.WSMsgType.BINARY:
                    break
                data = msg.data
                if inbound:
                    if not allowed(data, control):
                        break
                elif len(data) < 20 or data[5] not in (1, 4, 5, 6):
                    continue
                elif data[5] == 1:
                    gate.ready = True
                await target.send_bytes(data)

        tasks = (asyncio.create_task(pump(viewer, remote, True)), asyncio.create_task(pump(remote, viewer, False)))
        try:
            await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
        finally:
            if gate.stream is task:
                gate.ready = False
            for child in tasks:
                child.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)


def viewer_app(relay):
    app = web.Application()
    app.router.add_get('/stream', relay.stream)
    return app


def local_stream(port, grant):
    """Connect only to a trusted loopback NSL1 endpoint in the isolated namespace."""
    if type(port) is not int or not 0 < port <= 65535 or not grant:
        raise ValueError('invalid relay')

    async def no_redirect(*args):
        raise ValueError('relay redirect refused')

    @asynccontextmanager
    async def open_stream(control):
        trace = aiohttp.TraceConfig()
        trace.on_request_redirect.append(no_redirect)
        mode = 'take' if control else 'view'
        async with aiohttp.ClientSession(trace_configs=[trace]) as http:
            async with http.ws_connect(f'http://127.0.0.1:{port}/stream?{mode}=1',
                                       protocols=['nsl1', 'bearer.' + grant],
                                       max_msg_size=8388608, heartbeat=5) as remote:
                if remote.protocol != 'nsl1':
                    raise ValueError('invalid protocol')
                yield remote
    return open_stream
