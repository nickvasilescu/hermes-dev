"""Operator-only, interactive pairing. No bearer or pairing code in argv, environment, or UI."""
import argparse
import asyncio
import base64
import getpass
import hashlib
import secrets
from dataclasses import asdict, replace
from urllib.parse import parse_qs, urlsplit

from gateway.orchestration.t3.providers import DEFAULT, catalog, choices
from gateway.orchestration.t3.transport import Client, Refused, SCOPES, Settings, check_environment, request, session, write_private
from hermes_constants import get_hermes_home


async def _oauth(http, settings, code):
    url = settings.url + '/oauth/mcp/'
    redirect = 'http://127.0.0.1:32891/callback'
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
    registration = await request(http, url + 'register', body=dict(client_name='Hermes Inbox',
                                 redirect_uris=[redirect], token_endpoint_auth_method='none'))
    authorize = dict(client_id=registration['client_id'], response_type='code', redirect_uri=redirect,
                     code_challenge=challenge, code_challenge_method='S256', resource=settings.url + '/mcp',
                     state=secrets.token_urlsafe(32))
    await request(http, url + 'approval', body=authorize)
    decision = dict(_tag='pairing-code', access='approval-required', code=code)
    reply = await request(http, url + 'decision', body=dict(authorization=authorize, decision=decision))
    dest = urlsplit(reply['redirectTo'])
    query = parse_qs(dest.query)
    if dest._replace(query='').geturl() != redirect or query.get('state') != [authorize['state']]:
        raise Refused('invalid_oauth_response')
    token = await request(http, url + 'token', form=dict(grant_type='authorization_code', client_id=authorize['client_id'],
                          redirect_uri=redirect, code_verifier=verifier, code=query['code'][0], resource=authorize['resource']))
    if set(token['scope'].split()) != SCOPES:
        raise Refused('invalid_mcp_scope')
    return token['access_token']


async def pair(home, port, environment, code, bearer, *, projects=None, providers=None):
    settings = Settings(port, environment, '', bearer)
    async with session() as http:
        await check_environment(http, settings)
        settings = replace(settings, mcp=await _oauth(http, settings, code))
    async with Client(settings) as client:
        instances = (await client.config())['providers']
        options = choices(client.capabilities['providers'], instances)
        accounts = {c.provider: c.account for c in options if c.provider in (providers or [])}
        available = (await client.call('t3_project_list'))['projects']
        roots = {p['id']: p['workspaceRoot'] for p in available if p['id'] in (projects or [])
                 and not p['archivedAt'] and not p['deletedAt']}
        if set(roots) != set(projects or []) or set(accounts) != set(providers or []):
            raise Refused('unverified_project_or_provider')
        settings = replace(settings, accounts=accounts, projects=roots)
    write_private(home / 't3-inbox.json', asdict(settings))
    return settings


async def health(settings):
    async with Client(settings) as client:
        options, projects = await catalog(client)
        if (not projects or not options or {p['id'] for p in projects} != set(settings.projects)
                or {c.provider for c in options} != set(settings.accounts)):
            raise Refused('scope_changed')
        return dict(environment=settings.environment, protocol=client.protocol,
                    projects=sorted(settings.projects), choices=[c.public() for c in options],
                    default_available=sum((c.provider, c.model, c.effort) == DEFAULT for c in options) == 1)


async def _main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=['pair', 'health'])
    parser.add_argument('--port', type=int)
    parser.add_argument('--environment')
    parser.add_argument('--project', action='append')
    parser.add_argument('--provider', action='append')
    parser.add_argument('--isolated', action='store_true', help='Confirm a dedicated isolated worker VM with no host grants')
    args = parser.parse_args()
    home = get_hermes_home()
    if args.action == 'pair':
        if not all((args.port, args.environment, args.isolated, args.project, args.provider)):
            parser.error('Require --isolated --port --environment --project --provider')
        await pair(home, args.port, args.environment, getpass.getpass('T3 supervised pairing code: '),
                   getpass.getpass('Scoped T3 session: '), projects=args.project, providers=args.provider)
    print(await health(Settings.load(home)))


if __name__ == '__main__':
    try:
        asyncio.run(_main())
    except Refused as exc:
        raise SystemExit(str(exc)) from None
    except Exception:  # health: allow BLE001 -- OAuth and transport diagnostics may contain credentials
        raise SystemExit('T3 unavailable. Verify isolation, version, subscription and grants.') from None
