"""Answer a single live T3 question. Never submit a turn, approve a tool or grant a worker input."""
from dataclasses import replace

import aiohttp

from gateway.orchestration.handoff.control import authorize, dispatch
from gateway.orchestration.handoff.state import STEPS
from gateway.orchestration.t3.links import Links, Origin, Owner, digest
from gateway.orchestration.t3.portal import catalog, lock, read
from gateway.orchestration.t3.transport import Client, Refused, Settings
from gateway.session_persistence import authority_persistence
from persistence.core.errors import AuthorityRefusal


async def question(client, book, link, scope):
    view, run = await read(client, book, link, detail=True)
    if run['id'] != scope.run or not view['workspace'] or not link.get('native'):
        raise Refused('stale_generation')
    matches = [r for r in view['requests'] if r['id'] == scope.request and r['kind'] == 'computer']
    if len(matches) != 1 or matches[0]['binding'] != scope.binding:
        raise Refused('stale_request')
    return matches[0]['questions'][0]['text'].split('.')[-1]


async def route(client, book, owner, scope, store, conn, ref, params):
    links = [r for r in book.owned(owner, Origin('desktop')) if r['thread'] == scope.thread and r['confirmed']]
    if len(links) != 1 or links[0].get('parent') or links[0].get('client') != book.client:
        raise Refused('not_found')
    link = links[0]
    options, projects = await catalog(client)
    if not (any(o.selection() == link['selection'] and o.account == link['account'] for o in options)
            and any(p['id'] == link['project'] for p in projects)):
        raise Refused('permission_denied')
    step = await question(client, book, link, scope)
    authorize(conn, ref)
    current = await store.view(scope)
    if not current and params['action'] == 'view':
        def attached():
            try:
                return authorize(conn, ref).subject == scope.subject
            except AuthorityRefusal:
                return False
        await store.offer(scope, digest(scope.request, link['native']), step, attached)
    elif current and current['instruction'] != STEPS[step]:
        raise Refused('stale_request')
    result = await dispatch(store, scope, conn.actor.transport_id, params)
    authorize(conn, ref)
    if params['action'] in ('done', 'skip'):
        expected = 'done' if params['action'] == 'done' else 'skipped'
        if result['card']['status'] != expected or await question(client, book, link, scope) != step:
            raise Refused('stale_request')
        authorize(conn, ref)
        await client.respond(scope.thread, 'desk-' + digest(vars(scope), params['id']), scope.request,
                             answers={'choice': 'Returned' if expected == 'done' else 'Skipped'})
    return result


async def worker(conn, ref, params, parent, store):
    auth = conn.authority
    root = authority_persistence(auth).scope.profile_dir
    async with lock(auth):
        try:
            settings = Settings.load(root)
            owner = Owner(parent.profile, parent.parent, parent.subject, settings.environment)
            scope = replace(parent, environment=settings.environment, thread=params['thread_id'],
                            run=params['run_id'], request=params['request_id'], binding=params['binding'])
            async with Client(settings) as client:
                return await route(client, Links(root, settings), owner, scope, store, conn, ref, params)
        except (Refused, ValueError, TypeError, KeyError, OSError, aiohttp.ClientError):
            raise AuthorityRefusal('handoff_unavailable') from None
