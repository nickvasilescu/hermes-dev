"""Private loopback-only T3 Code 0.1.16 outside client. Never proxy caller-supplied RPC."""
import asyncio
import json
import os
import stat
from dataclasses import dataclass, field
from urllib.parse import quote

import aiohttp

from utils.files import fsync_directory

VERSION = '0.1.16'
SCOPES = {'orchestration:read', 'orchestration:operate'}
TOOLS = {'t3_project_list', 'orchestrator_capabilities', 't3_thread_launch', 't3_thread_list',
         't3_thread_read', 't3_thread_send', 't3_thread_organize'}
PROTOCOL = '2026-07-28'
INFO = {'name': 'Hermes Inbox', 'version': '1.0.0'}


class Refused(RuntimeError):
    """Only fixed diagnostics cross the private client boundary."""


def _private(info):
    if (not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_nlink != 1
            or not hasattr(os, 'geteuid') or info.st_uid != os.geteuid()):
        raise Refused('unsafe_configuration')


def read_private(path):
    _private(path.lstat())
    flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
    with os.fdopen(os.open(path, flags), encoding='utf-8-sig') as stream:
        _private(os.fstat(stream.fileno()))
        return json.load(stream)


def write_private(path, data):
    # The general atomic JSON writer intentionally follows an existing symlink.
    # Grants and owner receipts must never be published outside this profile.
    if path.is_symlink() or path.exists():
        _private(path.lstat())
    # Both names are protected across file tools, IPC, clones and backups.
    # A crash remnant needs operator review, not a second writer or a replay.
    stage = path.with_name(path.name + '.tmp')
    try:
        fd = os.open(stage, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise Refused('outcome_unknown') from None
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as stream:
            _private(os.fstat(fd))
            json.dump(data, stream)
            stream.flush()
            os.fsync(fd)
        os.replace(stage, path)
    except BaseException:
        stage.unlink(missing_ok=True)
        raise
    fsync_directory(path.parent)


@dataclass(frozen=True)
class Settings:
    port: int
    environment: str
    mcp: str = field(repr=False)
    bearer: str = field(repr=False)
    accounts: dict = field(default_factory=dict, repr=False)
    projects: dict = field(default_factory=dict)

    @classmethod
    def load(cls, home):
        path = home / 't3-inbox.json'
        try:
            return cls(**read_private(path))
        except (OSError, TypeError, ValueError):
            raise Refused('setup_required') from None

    @property
    def url(self):
        if type(self.port) is not int or not 0 < self.port < 65536 or not self.environment:
            raise Refused('invalid_environment')
        return f'http://127.0.0.1:{self.port}'


async def _redirect(*_):
    raise Refused('redirect_refused')


def session():
    trace = aiohttp.TraceConfig()
    trace.on_request_redirect.append(_redirect)
    return aiohttp.ClientSession(trust_env=False, cookie_jar=aiohttp.DummyCookieJar(),
                                 timeout=aiohttp.ClientTimeout(total=15), trace_configs=[trace])


async def request(http, url, token='', body=None, headers=None, form=None):
    fields = {'Accept': 'text/event-stream, application/json', 'x-t3-orchestration-protocol': '2', **(headers or {})}
    if token:
        fields['Authorization'] = 'Bearer ' + token
    verb = 'GET' if body is None and form is None else 'POST'
    async with http.request(verb, url, headers=fields, json=body, data=form, allow_redirects=False) as response:
        if response.status in (401, 403):
            raise Refused('authorization_required')
        if response.status not in (200, 201):
            raise Refused('server_refused')
        raw = bytearray()
        async for chunk in response.content.iter_chunked(65536):
            raw.extend(chunk)
            if len(raw) > 32 * 1024 * 1024:
                raise Refused('response_too_large')
        if response.content_type == 'text/event-stream':
            frames = [line[5:].lstrip() for line in raw.splitlines() if line.startswith(b'data:')]
            if not frames:
                raise Refused('incomplete_response')
            raw = frames[-1]
        return json.loads(raw)


async def check_environment(http, settings):
    info = await request(http, settings.url + '/.well-known/t3/environment')
    if (info['environmentId'] != settings.environment or info['serverVersion'] != VERSION
            or info.get('orchestrationProtocolVersion') != 2
            or not info['capabilities'].get('threadSettlement')):
        raise Refused('incompatible_environment')
    auth = await request(http, settings.url + '/api/auth/session', settings.bearer)
    if not auth['authenticated'] or set(auth.get('scopes', [])) != SCOPES:
        raise Refused('invalid_session_scope')
    return info['orchestrationProtocolVersion']


class Client:
    def __init__(self, settings):
        self.settings = settings

    async def __aenter__(self):
        self.http = session()
        try:
            self.protocol = await check_environment(self.http, self.settings)
            tools = await self._mcp('tools/list', {})
            if not TOOLS <= {t['name'] for t in tools['tools']}:
                raise Refused('incompatible_tools')
            self.capabilities = await self.call('orchestrator_capabilities')
            if self.capabilities['runtimeMode'] != 'approval-required' or self.capabilities.get('parentThreadId'):
                raise Refused('invalid_mcp_scope')
            return self
        except BaseException:
            await self.http.close()
            raise

    async def __aexit__(self, *exc):
        await self.http.close()

    async def _mcp(self, method, params):
        headers = {'mcp-method': method, 'mcp-protocol-version': PROTOCOL}
        if 'name' in params:
            headers['mcp-name'] = params['name']
        params['_meta'] = {'io.modelcontextprotocol/protocolVersion': PROTOCOL,
                           'io.modelcontextprotocol/clientInfo': INFO,
                           'io.modelcontextprotocol/clientCapabilities': {'extensions': {'io.modelcontextprotocol/events': {}}}}
        response = await request(self.http, self.settings.url + '/mcp', self.settings.mcp,
                                 dict(jsonrpc='2.0', id=1, method=method, params=params), headers)
        result = response.get('result') or {}
        if response.get('id') != 1 or not result or result.get('isError'):
            raise Refused('operation_not_confirmed')
        return result

    async def call(self, name, **args):
        if name not in TOOLS:
            raise Refused('unsupported_tool')
        result = await self._mcp('tools/call', dict(name=name, arguments=args))
        if 'structuredContent' not in result:
            raise Refused('incomplete_response')
        return result['structuredContent']

    async def events(self, name, cursor):
        return await self._mcp('events/poll', dict(name=name, cursor=cursor))

    async def snapshot(self, thread):
        url = self.settings.url + '/api/orchestration/threads/' + quote(thread, safe='')
        return await request(self.http, url, self.settings.bearer)

    async def _rpc(self, method, payload, stream=False):
        url = self.settings.url + '/ws?orchestrationProtocol=2'
        headers = {'Authorization': 'Bearer ' + self.settings.bearer}
        async with asyncio.timeout(12), self.http.ws_connect(url, headers=headers, max_msg_size=33554432) as ws:
            await ws.send_json(dict(_tag='Request', id='1', tag=method, payload=payload, headers=[]))
            while True:
                msg = await ws.receive_json()
                if msg.get('requestId') != '1':
                    continue
                if stream and msg['_tag'] == 'Chunk':
                    return msg['values'][0]
                if msg['_tag'] == 'Exit' and msg['exit']['_tag'] == 'Success':
                    return msg['exit']['value']
                raise Refused('rpc_not_confirmed')

    async def config(self):
        return await self._rpc('server.getConfig', {})

    async def family(self, thread):
        return await self._rpc('orchestration.getThreadFamily', {'threadId': thread})

    async def progress(self, thread, sequence):
        return await self._rpc('orchestration.subscribeThread', dict(threadId=thread, afterSequence=sequence), True)

    async def diff(self, thread, ordinal):
        return await self._rpc('orchestration.getFullThreadDiff', dict(threadId=thread, toTurnCount=ordinal))

    async def release(self, thread, run, command):
        return await self._rpc('orchestration.dispatchCommand', dict(type='queued-run.start',
                               commandId=command, threadId=thread, runId=run))

    async def settle(self, thread, run, command):
        return await self._rpc('orchestration.dispatchCommand', dict(type='thread.settle',
                               commandId=command, threadId=thread, expectedLatestRunId=run))

    async def interrupt(self, thread, run, command):
        # MCP stop=true ignores runId and also stops descendants. Interrupting
        # without stop would immediately advance the queue instead of holding it.
        return await self._rpc('orchestration.dispatchCommand', dict(type='run.interrupt',
                               commandId=command, threadId=thread, runId=run, holdQueue=True))

    async def respond(self, thread, command, request_id, **answer):
        return await self._rpc('orchestration.dispatchCommand', dict(type='runtime-request.respond',
                               commandId=command, threadId=thread, requestId=request_id, **answer))

    async def steer(self, thread, run, command, text, *, agent):
        # deliveryIntent would retarget to whichever run is active on receipt.
        await self._rpc('orchestration.dispatchCommand', dict(type='message.dispatch',
                        commandId=command, messageId=command, threadId=thread, text=text, attachments=[],
                        createdBy='agent' if agent else 'user', creationSource='mcp' if agent else 'web',
                        dispatchMode=dict(type='steer_active', targetRunId=run)))
        # A racing completion can turn a late steer into a new message. Never
        # advertise uptake on the old run or replay the write in that case.
        data = (await self.snapshot(thread))['projection']
        if [m['runId'] for m in data['messages'] if m['id'] == command and m['threadId'] == thread] != [run]:
            raise Refused('outcome_unknown')
