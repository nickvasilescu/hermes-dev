"""Opt-in: pinned real T3, no external inference. Only the app-server peer is a fixture."""
from dataclasses import replace
import hashlib
import json
import os
from pathlib import Path
import shutil
import socket
import subprocess
import urllib.error
import urllib.request

import pytest

from tests.waiting import async_wait_until, wait_until


class Server:
    def __init__(self, root, binary):
        self.root = root
        self.binary = binary
        self.project = root / 'demo'
        self.project.mkdir()
        home = root / 'user'
        home.mkdir()
        tools = root / 'bin'
        tools.mkdir()
        shutil.copyfile(Path(__file__).parent / 'fixtures/codex', tools / 'codex').chmod(0o700)
        self.env = dict(PATH=f'{tools}:/usr/bin:/bin', HOME=str(home), TMPDIR=str(root),
                        DO_NOT_TRACK='1', T3CODE_TELEMETRY_ENABLED='false')
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            self.port = sock.getsockname()[1]
        self.url = f'http://127.0.0.1:{self.port}'
        for args in (['init', '-q', '-b', 'main'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
                                                   'commit', '-qm', 'init', '--allow-empty']):
            subprocess.run(['git', *args], cwd=self.project, env=self.env, check=True)

    def ready(self):
        assert self.proc.poll() is None, 'T3 exited during bootstrap'
        try:
            client = urllib.request.build_opener(urllib.request.ProxyHandler({}))
            with client.open(self.url + '/.well-known/t3/environment', timeout=2) as response:
                self.environment = json.load(response)['environmentId']
            return True
        except (urllib.error.URLError, TimeoutError):
            return False

    def start(self):
        self.proc = subprocess.Popen([self.binary, '--base-dir', self.root / 'data', '--host', '127.0.0.1',
                                      '--port', str(self.port), '--no-browser', '--auto-bootstrap-project-from-cwd'],
                                     env=self.env, cwd=self.project, stdout=subprocess.DEVNULL)
        wait_until(self.ready, timeout=30, what='isolated T3 descriptor')
        assert self.proc.poll() is None

    def stop(self):
        self.proc.terminate()
        self.proc.wait(timeout=15)

    def grant(self, *args):
        return subprocess.check_output([self.binary, 'auth', *args, '--base-dir', self.root / 'data',
                                        '--scope', 'orchestration:read', '--scope', 'orchestration:operate',
                                        '--ttl', '15m'], env=self.env, cwd=self.project, text=True, timeout=10).strip()

    async def pair(self, profile):
        from gateway.orchestration.t3.setup import pair
        from gateway.orchestration.t3.transport import Client, Settings
        code = json.loads(self.grant('pairing', 'create', '--json'))['credential']
        bearer = self.grant('session', 'issue', '--token-only')
        client = Client(Settings(self.port, self.environment, '', bearer))
        from gateway.orchestration.t3.transport import session, request
        async with session() as client.http:
            async def provider_ready():
                instances = (await client.config())['providers']
                return any(p['status'] == 'ready' and p['auth'].get('email') for p in instances)

            await async_wait_until(provider_ready, timeout=20, what='T3 provider running offline fixture')
            projects = await request(client.http, self.url + '/api/projects', bearer)
            self.project_id = projects['projects'][0]['id']
        return await pair(profile, self.port, self.environment, code, bearer, providers=['codex'], projects=[self.project_id])


@pytest.fixture
def server(tmp_path_factory):
    binary = next((Path(folder) / 't3' for folder in os.get_exec_path()
                   if Path(folder).name == '0.1.16' and (Path(folder) / 't3').is_file()), None)
    if not binary:
        pytest.skip('Requires the disposable T3 Code 0.1.16 Linux x64 executable')
    with Path(binary).open('rb') as f:
        assert hashlib.file_digest(f, 'sha256').hexdigest() == '2b1bf68473172390ea36885fb73cb5ef1c93e1d5f8d6afcfc380ae607a1f3957'
    server = Server(tmp_path_factory.mktemp('t3'), binary)
    try:
        server.start()
        yield server
    finally:
        server.stop()


@pytest.mark.platforms('linux')
@pytest.mark.asyncio
async def test_real_scoped_pair_discover_and_reject_a_substituted_environment(server, tmp_path):
    from gateway.orchestration.t3.transport import Client, Refused, Settings

    await server.pair(tmp_path)
    settings = Settings.load(tmp_path)
    async with Client(settings) as client:
        assert (await client.call('t3_project_list'))['projects'][0]['title'] == 'demo'
        assert (await client.events('thread.run_settled', None))['cursor']
        assert 'threads' in await client.call('t3_thread_list', allProjects=True)
        assert 'providers' in await client.config()
    with pytest.raises(Refused, match='environment'):
        async with Client(replace(settings, environment='wrong')):
            pytest.fail('wrong environment accepted')
    from gateway.orchestration.t3.setup import health
    ready = await health(settings)
    assert ready['environment'] == server.environment and ready['projects'] == [server.project_id]
    assert ready['protocol'] == 2 and ready['default_available'] is False
    assert 'fixture@example.invalid' not in str(ready)
    for changed in (dict(accounts={'codex': 'another'}), dict(projects={server.project_id: '/another'})):
        with pytest.raises(Refused, match='scope_changed'):
            await health(replace(settings, **changed))
