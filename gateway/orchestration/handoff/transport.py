"""Two listeners: an operator-only Unix control plane and a TLS viewer-only stream.

A normal profile (including a shared machine) has neither and fails closed.
"""
import json
from pathlib import Path
import re
import stat

import aiohttp
from aiohttp import web

from gateway.orchestration.t3.links import digest
from persistence.core.errors import AuthorityRefusal


class LocalBroker:
    def __init__(self, path, computer, origin, permitted):
        self.path = path
        self.computer = computer
        self.origin = origin
        self.permitted = permitted

    def allows(self, scope, step):
        return step in ('layout', 'color') and self.permitted(scope)

    async def call(self, row, action):
        try:
            async with aiohttp.ClientSession(connector=aiohttp.UnixConnector(path=str(self.path)),
                                             timeout=aiohttp.ClientTimeout(total=8)) as http:
                async with http.post('http://localhost/control', json=dict(row=row, action=action),
                                     allow_redirects=False) as response:
                    if response.status == 200:
                        result = await response.json()
                        if action not in ('watch', 'take') and result is None:
                            return None
                        if (isinstance(result, dict) and result.get('streamUrl') == self.origin
                                and re.fullmatch(r'[a-zA-Z0-9_-]{43}', result['grant'])):
                            return dict(streamUrl=self.origin, grant=result['grant'])
        except (KeyError, ValueError, TypeError, OSError, aiohttp.ClientError):
            raise AuthorityRefusal('control_unavailable') from None
        raise AuthorityRefusal('control_unavailable')


def configured():
    # Never load a user/model-writable attestation, URL or computer choice.
    root = Path('/run/hermes-isolated-relay')
    config, socket = root / 'lease.json', root / 'control.sock'
    try:
        for path, expected in [(root, stat.S_ISDIR), (config, stat.S_ISREG), (socket, stat.S_ISSOCK)]:
            meta = path.lstat()
            if meta.st_uid or not expected(meta.st_mode) or meta.st_mode & (0o007 if path == socket else 0o022):
                return None
        spec = json.loads(config.read_text(encoding='utf-8-sig'))
        if (spec['mode'] != 'exclusive-linux-choice-v1' or not spec['computer']
                or spec['computer'] == '998d119b-ab4e-41ae-aff7-673984a66521'
                or not re.fullmatch(r'https://[a-z0-9.-]+', spec['origin'])):
            return None
        owners = frozenset(spec['scopes'])
        return LocalBroker(socket, spec['computer'], spec['origin'], lambda scope: digest(vars(scope)) in owners)
    except (KeyError, ValueError, TypeError, OSError):
        return None


def admin_app(relay):
    if not relay.gate.journal:
        raise ValueError('persistent isolation lock required')

    async def control(request):
        params = await request.json()
        try:
            return web.json_response(await relay.call(params['row'], params['action']))
        except AuthorityRefusal:
            raise web.HTTPConflict() from None
    app = web.Application(client_max_size=2048)
    app.router.add_post('/control', control)
    return app
