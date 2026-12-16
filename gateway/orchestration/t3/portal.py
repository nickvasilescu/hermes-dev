"""A scoped outside client, never a conversation or a second execution queue."""
import asyncio
import datetime as dt

import aiohttp

from gateway.orchestration.bridge import canonical, native
from gateway.orchestration.t3.links import Links, Origin, Owner, digest
from gateway.orchestration.t3.projection import ACTIVE, card, current, held_identity, native as native_identity
from gateway.orchestration.t3.providers import DEFAULT, catalog
from gateway.orchestration.t3.transport import Client, Refused, Settings
from gateway.session_authorities import served_profile_name
from gateway.session_contract import SessionRef
from gateway.session_persistence import authority_persistence
from persistence.core.errors import AuthorityRefusal
from tui_gateway.contracts.canonical_sessions import T3Params

READ = {'list', 'open', 'catalog', 'diff'}
FILE = {'settle', 'unsettle', 'snooze', 'unsnooze'}
RESPOND = {'approve', 'deny', 'answer'}


def _text(value):
    if not value.strip() or len(value) > 24000:
        raise Refused('invalid_params')
    return value


def _selection(cmd, options):
    wanted = (cmd.provider, cmd.model, cmd.effort) if cmd.provider or cmd.model or cmd.effort else DEFAULT
    matches = [o for o in options if (o.provider, o.model, o.effort) == wanted]
    if len(matches) != 1:
        raise Refused('provider_unavailable')
    return matches[0]


def _verify(link, data):
    thread = data['thread']
    run = current(data)
    if (thread['id'] != link['thread'] or thread['projectId'] != link['project'] or thread['deletedAt']
            or thread['runtimeMode'] != 'approval-required' or thread['modelSelection'] != link['selection']
            or run['modelSelection'] != link['selection'] or thread['archivedAt']
            or run['providerInstanceId'] != link['selection']['instanceId']
            or thread['lineage']['parentThreadId'] != link.get('parent')):
        raise Refused('thread_changed')
    if run['status'] == 'queued' and run.get('queueHeld'):
        identity = held_identity(data, link)
    else:
        identity = native_identity(data, run, link.get('native'))
    if identity and link.get('native', identity) != identity:
        raise Refused('provider_session_changed')
    path = thread['worktreePath']
    if link.get('path') and link['path'] != path:
        raise Refused('workspace_changed')
    return run, identity


async def read(client, book, link, *, detail=False):
    thread = link['thread']
    if (link['project'] not in client.settings.projects
            or client.settings.accounts.get(link['selection']['instanceId']) != link['account']):
        raise Refused('scope_changed')
    if detail:
        observed = (await client.call('t3_thread_read', threadId=thread))['thread']
        if observed['threadId'] != thread:
            raise Refused('thread_changed')
        event = await client.progress(thread, 0)
        data = event['projection'] if event['kind'] == 'snapshot' else (await client.snapshot(thread))['projection']
    else:
        data = (await client.snapshot(thread))['projection']
    run, identity = _verify(link, data)
    path = data['thread']['worktreePath']
    if identity and (not path or path == client.settings.projects[link['project']]):
        raise Refused('workspace_changed')
    if identity and path and not link.get('native'):
        link.update(native=identity, path=path)
        book.save()
    # A queue receipt names a future run, not a transfer of the live run's
    # controls or notice destination. Advance only from the T3 projection.
    routes = link.get('followups', {})
    if run['id'] in routes and run['status'] != 'queued':
        destination = routes.pop(run['id'])
        if destination:
            link.update(run=run['id'], origin=destination)
        link.pop('reply', None)
        book.save()
    from gateway.orchestration.handoff.projection import classify
    view = card(data, run, identity, detail=detail)
    if detail:
        classify(view, data, run, identity, client.settings.environment)
    return view, run


async def _family(client, book, roots):
    # Discover only descendants of a linked root. Provider-native subagents are timeline items.
    found = {r['thread']: r for r in roots}
    for root in roots:
        if root.get('parent'):
            continue
        family = await client.family(root['thread'])
        for child in family['threads']:
            lineage = child['lineage']
            if (lineage['rootThreadId'] != root['thread'] or not lineage['parentThreadId'] or child['id'] in found
                    or child['projectId'] != root['project'] or child['runtimeMode'] != 'approval-required'
                    or child['modelSelection']['instanceId'] not in client.settings.accounts or child['deletedAt']):
                continue
            key = digest(root['key'], child['id'])
            row = dict(owner=root['owner'], origin=root['origin'], key=key, thread=child['id'], parent=lineage['parentThreadId'],
                       project=child['projectId'], selection=child['modelSelection'], confirmed=True,
                       account=client.settings.accounts[child['modelSelection']['instanceId']])
            found[child['id']] = book.rows.setdefault(key, row)
            book.save()
    return found


async def _launch(client, book, receipt, cmd, check):
    if not cmd.title.strip() or len(cmd.title) > 110 or cmd.thread_id or cmd.workspace not in ('', 'worktree'):
        raise Refused('invalid_params')
    options, projects = await catalog(client)
    choice = _selection(cmd, options)
    project = cmd.project or (projects[0]['id'] if len(projects) == 1 else '')
    if not any(p['id'] == project for p in projects):
        raise Refused('select_project')
    task = _text(cmd.task)
    check()
    receipt.update(project=project, selection=choice.selection(), account=choice.account)
    book.rows[receipt['key']] = receipt
    book.save()
    check()
    reply = await client.call('t3_thread_launch', projectId=project, title=cmd.title.strip(), message=task,
                              modelSelection=choice.selection(), runtimeMode='approval-required',
                              workspaceStrategy=dict(type='worktree', baseRef='HEAD', startFromOrigin=False),
                              clientRequestId=receipt['key'])
    if reply['projectId'] != project or reply['modelSelection'] != choice.selection():
        raise Refused('target_changed')
    receipt.update(thread=reply['threadId'], run=reply['runId'], confirmed=True)
    book.save()
    return dict(thread_id=reply['threadId'], run_id=reply['runId'], status=reply['status'])


def _decision(cmd, view):
    match = next((r for r in view['requests'] if r['id'] == cmd.request_id), None)
    if not match:
        raise Refused('stale_request')
    if match['kind'] == 'computer':
        raise Refused('permission_denied')
    if match['kind'] == 'approval' and cmd.action in ('approve', 'deny'):
        return dict(decision='accept' if cmd.action == 'approve' else 'decline')
    answers = cmd.answers or {}
    if cmd.action != 'answer' or not answers or set(answers) != {q['id'] for q in match['questions']}:
        raise Refused('invalid_response')
    for q in match['questions']:
        if _text(answers[q['id']]) not in q['options'] and not q['custom']:
            raise Refused('invalid_response')
    return dict(answers=answers)


async def _mutate(client, cmd, link, view, key, origin):
    thread, run = cmd.thread_id, cmd.run_id
    if cmd.action in RESPOND:
        await client.respond(thread, key, cmd.request_id, **_decision(cmd, view))
    elif cmd.action == 'settle':
        if view['state'] not in ('completed', 'failed', 'interrupted') or view['queued']:
            raise Refused('session_busy')
        await client.settle(thread, run, key)
    elif cmd.action in FILE:
        until = (dt.datetime.now(dt.UTC) + dt.timedelta(hours=1)).isoformat().replace('+00:00', 'Z')
        await client.call('t3_thread_organize', threadId=thread, action=cmd.action,
                          **({'snoozedUntil': until} if cmd.action == 'snooze' else {}))
    elif cmd.action == 'stop':
        if view['state'] not in ACTIVE | {'blocked', 'review'}:
            raise Refused('session_idle')
        await client.interrupt(thread, run, key)
    elif cmd.action == 'resume' and view['state'] == 'held' and view['resumable'] and not cmd.task:
        await client.release(thread, run, key)
    elif not link.get('native') or not view['continuable']:
        raise Refused('continuation_unavailable')
    elif cmd.action == 'steer' and view['steerable']:
        await client.steer(thread, run, key, _text(cmd.task), agent=origin.kind == 'bot')
    elif cmd.action == 'queue' or (cmd.action == 'resume' and view['resumable']):
        result = await client.call('t3_thread_send', threadId=thread, message=_text(cmd.task), mode='queue',
                                   clientRequestId=key)
        if result.get('threadId') != thread or not result.get('runId'):
            raise Refused('operation_not_confirmed')
        run = result['runId']
    else:
        raise Refused('stale_generation')
    return dict(thread_id=thread, run_id=run, status='accepted')


async def _list(client, book, rows, origin):
    # A retired thread must not hide an unrelated live permission prompt.
    views = []
    incomplete = False
    for root in rows:
        if root.get('parent'):
            continue
        try:
            view, _ = await read(client, book, root)
            if origin.kind != 'desktop' and view['run_id'] != root['run']:
                continue
            views.append(view)
            if origin.kind == 'desktop':
                family = await _family(client, book, [root])
                for child in family.values():
                    if child.get('parent'):
                        views.append((await read(client, book, child))[0])
        except Refused:
            incomplete = True
    return dict(threads=sorted(views, key=lambda v: (v['created'], v['thread_id']), reverse=True), incomplete=incomplete)


async def _action(client, book, owner, origin, cmd, check):
    rows = book.owned(owner, origin)
    if cmd.action == 'catalog':
        options, projects = await catalog(client)
        return dict(choices=[c.public() for c in options], projects=projects)
    if cmd.action == 'list':
        return await _list(client, book, rows, origin)
    if cmd.action not in READ:
        if not cmd.command_id or len(cmd.command_id) > 160:
            raise Refused('invalid_params')
        receipt = book.intent(owner, origin, cmd.command_id, cmd.model_dump(exclude={'session_id', 'profile'}))
        if receipt.get('confirmed'):
            return dict(thread_id=receipt.get('thread', cmd.thread_id), run_id=receipt['run'], existing=True)
        if cmd.action == 'start':
            return await _launch(client, book, receipt, cmd, check)
    link = next((r for r in rows if r['thread'] == cmd.thread_id), None)
    if not link or (origin.kind != 'desktop' and link.get('parent')):
        raise Refused('not_found')
    if cmd.action == 'open':
        view, run = await read(client, book, link, detail=True)
        if origin.kind != 'desktop' and run['id'] != link['run']:
            raise Refused('stale_generation')
        return dict(thread=view)
    if cmd.action not in FILE | {'stop', 'deny', 'diff'}:
        options, projects = await catalog(client)
        if not any(o.selection() == link['selection'] and o.account == link['account'] for o in options):
            raise Refused('provider_unavailable')
        if not any(p['id'] == link['project'] for p in projects):
            raise Refused('workspace_changed')
    view, run = await read(client, book, link, detail=True)
    if cmd.run_id != run['id'] or (origin.kind != 'desktop' and cmd.run_id != link.get('run')):
        raise Refused('stale_generation')
    if cmd.action == 'diff':
        result = await client.diff(cmd.thread_id, run['ordinal'])
        if result['threadId'] != cmd.thread_id or result['toTurnCount'] != run['ordinal']:
            raise Refused('thread_changed')
        return dict(diff=result['diff'], repositories=result.get('repositories', []))
    if cmd.action in RESPOND:
        _decision(cmd, view)
    release = cmd.action == 'resume' and view['state'] == 'held'
    if not release and cmd.action in ('queue', 'resume', 'steer') and _text(cmd.task).lstrip().startswith('/'):
        # T3 treats slash commands as maintenance, not provider instructions.
        raise Refused('invalid_params')
    book.rows[receipt['key']] = receipt
    book.save()
    check()
    result = await _mutate(client, cmd, link, view, receipt['key'], origin)
    receipt.update(confirmed=True, run=result['run_id'])
    if cmd.action in ('queue', 'resume') and not release:
        link.setdefault('followups', {})[result['run_id']] = None if origin.kind == 'desktop' else vars(origin)
    book.save()
    return result


def lock(auth):
    return auth.__dict__.setdefault('_t3_lock', asyncio.Lock())


async def operate(auth, parent, subject, origin, params, check):
    check()
    try:
        cmd = T3Params.model_validate({**params, 'session_id': parent})
        if origin.kind != 'desktop' and cmd.action in FILE | RESPOND | {'diff'}:
            raise Refused('permission_denied')
        root = authority_persistence(auth).scope.profile_dir
        async with lock(auth):
            settings = Settings.load(root)
            if (cmd.environment or (origin.kind == 'desktop' and cmd.action not in ('list', 'catalog'))) and (
                    cmd.environment != settings.environment):
                raise Refused('environment_changed')
            owner = Owner(str(auth.profile_id), parent, subject, settings.environment)
            book = Links(root, settings)
            async with Client(settings) as client:
                check()
                result = await _action(client, book, owner, origin, cmd, check)
                check()
                return dict(result, environment=settings.environment, protocol=client.protocol)
    except AuthorityRefusal:
        raise
    except Refused as exc:
        raise AuthorityRefusal(str(exc)) from None
    except (ValueError, KeyError, TypeError, OSError, aiohttp.ClientError):
        raise AuthorityRefusal('t3_unavailable') from None


async def desktop(connection, ref, params):
    auth, actor = connection.authority, connection.actor
    parent = await asyncio.to_thread(auth.logical_owner, ref.session_id)
    target = SessionRef(auth.profile_id, parent)

    def check():
        if not native(connection) or ref.profile_id != auth.profile_id:
            raise AuthorityRefusal('permission_denied')
        capability = 'session:read' if params['action'] in READ else 'session:control'
        auth.authorize(actor, target, capability)
        if params['action'] in RESPOND:
            auth.authorize(actor, target, 'session:respond' if params['action'] == 'answer' else 'session:approve')
        if not canonical(auth, parent, actor.subject, 'session:operator' in actor.capabilities):
            raise AuthorityRefusal('permission_denied')
        auth._require_admission_open()

    return await operate(auth, parent, actor.subject, Origin('desktop'), params, check)


async def bot(conn, row, args, check):
    auth, subject = conn.authority, row.principal_id
    args = dict(args)
    if args.pop('profile', '') not in ('', served_profile_name(auth.profile_id)):
        raise AuthorityRefusal('profile_mismatch')
    action = args.get('action')
    if action not in ('catalog', 'start', 'list', 'open', 'status', 'stop', 'steer', 'continue', 'queue'):
        raise AuthorityRefusal('invalid_params')
    if action in ('stop', 'steer', 'continue', 'queue') and args.get('thread_id', '') not in row.payload.get('text', ''):
        # With multiple possible outcomes, a model-selected id is not disambiguation.
        args_id = args.get('thread_id')
        listing = await bot(conn, row, dict(action='list'), check)
        if listing['incomplete'] or [t['thread_id'] for t in listing['threads']] != [args_id]:
            raise AuthorityRefusal('ambiguous_thread')
    args['action'] = {'status': 'open', 'continue': 'queue'}.get(action, action)
    args['command_id'] = digest(row.admission_id, args)
    result = await operate(auth, row.target_session_id, subject, Origin('bot', row.admission_id), args, check)
    if 'thread' in result:
        result = result['thread']
        result.pop('items')
        result.pop('requests')
    return result
