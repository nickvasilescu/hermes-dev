"""Admit work into real local Desktop conversations without changing the focused chat."""
from __future__ import annotations

import asyncio
import hashlib
import json
import time
from dataclasses import dataclass, replace

from gateway.config import Platform
from gateway.orchestration import placement
from gateway.orchestration.bridge import native, routes
from gateway.orchestration.ledger import FINISHED, Link, ledger, linked_admission
from gateway.owner_identity import same_owner
from gateway.session_authorities import async_owner_scope, served_profile_name
from gateway.session_contract import SessionRef, Submission
from gateway.session_local_title import title_new_session, validate_title
from gateway.session_persistence import authority_persistence
from gateway.session_policy import restore_policy
from gateway.session_queued_controls import steer_queued
from gateway.session_results import admission_result
from gateway.workspace.controls import live_workspace
from persistence.core.errors import AuthorityRefusal


@dataclass(frozen=True)
class Command:
    action: str
    profile: str = ''
    project: str = ''
    workspace: str = ''
    title: str = ''
    task: str = ''
    session_id: str = ''

    @classmethod
    def parse(cls, args):
        if (not isinstance(args, dict) or not args.get('action') or args.keys() - cls.__annotations__.keys()
                or any(not isinstance(v, str) or len(v) > (24000 if k == 'task' else 256) for k, v in args.items())):
            raise AuthorityRefusal('invalid_params')
        value = cls(**{k: v.strip() for k, v in args.items()})
        if value.action in ('start', 'continue', 'steer') and not value.task:
            raise AuthorityRefusal('invalid_params')
        if value.action != 'start' and (value.workspace or value.project):
            raise AuthorityRefusal('invalid_params')
        return value


def _authorized(conn, parent):
    auth = conn.authority
    auth._require_admission_open()
    if not native(conn) or auth.executing.get(parent.target_session_id) != parent.generation:
        raise AuthorityRefusal('stale_generation')


def _request_id(row, cmd):
    # Same instruction twice in one turn (including a lost tool reply) starts work only once.
    data = json.dumps([row.admission_id, vars(cmd)], sort_keys=True).encode()
    return 'work-' + hashlib.sha256(data).hexdigest()[:32]


async def _catalog(allowed, parent):
    agents = []
    candidates = await asyncio.to_thread(placement.projects) if len(allowed) > 1 else []
    for profile, auth in allowed.items():
        async with async_owner_scope(auth):
            projects = await asyncio.to_thread(placement.catalog, candidates if auth is not parent else [])
            agents.append({'profile': profile, 'projects': projects})
    return {'agents': agents}


async def _find(target, title):
    found = {}
    for scope in ('live', 'stored'):
        page = await target.list_sessions(None, {'scope': scope, 'limit': 80})
        for row in page['sessions']:
            name = row.get('title') or ''
            if row['source'] not in ('gui', 'desktop') or name == 'Bot Chat' or title.casefold() not in name.casefold():
                continue
            sid = row['session_id']
            found[sid] = dict(session_id=sid, title=name, running=bool(row.get('running')))
    return {'threads': list(found.values())[:20]}


async def _new(target, cmd, request, check, candidates):
    title = validate_title(cmd.title[:110])
    if title.casefold().startswith('bot chat'):
        raise AuthorityRefusal('invalid_params')
    workspace = cmd.workspace or ('worktree' if cmd.project else 'local')
    params = await asyncio.to_thread(placement.placement, cmd.project, workspace, request, candidates)
    check()
    auth = target.authority
    ref = await target._create(params, None, attach=False)
    store = authority_persistence(auth)
    existing = await asyncio.to_thread(store.sessions.get_by_title, title)
    if existing and existing.session_id != ref.session_id:
        title = f'{title} · {request[-6:]}'
    await asyncio.to_thread(title_new_session, auth, ref, title)
    return ref, title, workspace


def _existing(target, sid, human_text, linked):
    auth = target.authority
    store = authority_persistence(auth)
    row = store.sessions.get(sid)
    if (not row or row.source not in ('gui', 'desktop') or row.hidden or row.archived
            or row.title == 'Bot Chat' or auth.logical_owner(sid) != sid):
        raise AuthorityRefusal('not_found')
    # Naming an unrelated thread in tool arguments is not the person's consent.
    if not linked and sid not in human_text and not (row.title and len(row.title) >= 5 and
                                                     row.title.casefold() in human_text.casefold()):
        raise AuthorityRefusal('permission_denied')
    binding = store.bindings.receipt(sid)
    if not binding or not same_owner(binding.principal_id, target.actor.subject):
        raise AuthorityRefusal('permission_denied')
    policy = restore_policy(binding.policy)
    workspace = 'cloud' if 'execution_target' in json.loads(policy.request_json) else (
        'worktree' if '/.worktrees/' in policy.cwd else 'local')
    return row.title or 'Thread', workspace


async def _control(target, ref, cmd, linked):
    auth = target.authority
    db = authority_persistence(auth)
    auth.authorize(target.actor, ref, 'session:control' if cmd.action == 'stop' else 'session:read')
    if linked:
        row = await asyncio.to_thread(linked_admission, db, linked)
    else:
        rows = await asyncio.to_thread(db.admissions.list, session_id=ref.session_id, pending_only=False)
        row = next((r for r in reversed(rows) if same_owner(r.principal_id, target.actor.subject)), None)
    if row is None:
        raise AuthorityRefusal('not_found')
    if cmd.action == 'stop':
        if row.status in ('started', 'queued'):
            await target.cancel(ref, {'admission_id': row.admission_id})
            return {'stop_requested': True, 'session_id': ref.session_id}
        return {'stop_requested': False, 'status': row.status, 'outcome': row.outcome}
    result = await asyncio.to_thread(admission_result, db, row.admission_id) if row.status == 'terminal' else None
    return {**(linked.view() if linked else {}), 'session_id': ref.session_id,
            'status': row.status, 'outcome': row.outcome,
            'result': str(((result or {}).get('result') or {}).get('final_response') or '')[:3500]}


async def _submit(target, link, cmd, book, linked):
    ref = SessionRef(link.home, link.session_id)
    auth = target.authority
    # Write the intent before admission. Restart looks up the exact FIFO request, never submits twice.
    generation = auth.executing.get(ref.session_id)
    if cmd.action == 'steer' and generation is None:
        raise AuthorityRefusal('session_idle')
    if cmd.action == 'steer' and linked:
        # A newer direct prompt can be running in the same chat. The link is
        # authority to steer its own claim, not the latest occupant of the slot.
        row = await asyncio.to_thread(linked_admission, authority_persistence(auth), linked)
        if (not row or row.status != 'started' or row.generation != generation
                or auth.executing.get(ref.session_id) != generation):
            raise AuthorityRefusal('stale_generation')
    if cmd.action == 'continue' and generation is not None:
        raise AuthorityRefusal('session_busy')
    await book.save(link)
    # The Inbox preview comes from the first persisted prompt. Keep routing instructions
    # model-only, never interpret a delegated path as a slash command, and keep steers text-only.
    text = 'Task: ' + cmd.task if cmd.task.startswith('/') else cmd.task
    payload = {'text': text}
    if cmd.action != 'steer':
        payload['api_text'] = ('[Delegated from the user’s main Bot Chat. Own this work here. Do not hand it off. '
                               'Use work_update if available, including verification evidence or review status. '
                               'Return a concise report. Do not assume '
                               'additional permissions or delegate back to the parent.]\n' + text)
    origin = 'owner' if link.home == str(book.path.parent) else 'sibling'
    try:
        receipt = await auth.submit(target.actor, Submission(link.request, ref, payload, 'queue'),
                                    background_work=origin, resumes_hold=True)
    except AuthorityRefusal as exc:
        await book.save(link, state='failed', refusal=exc.reason)
        raise
    answer = dict(link.view(), state='running' if receipt.status == 'started' else 'queued',
                  admission_id=receipt.admission_id, status=receipt.status)
    if cmd.action == 'steer' and receipt.status == 'queued':
        try:
            await steer_queued(target, ref, {'admission_id': receipt.admission_id}, expected_generation=generation)
            await book.save(link, notice='steering')
            answer['steer'] = 'transferred'
        except AuthorityRefusal:
            answer['steer'] = 'queued for next turn, not delivered as a live steer'
    return answer


async def _run(conn, parent, target, profile, cmd, linked, book, request, candidates):
    auth = target.authority

    def check():
        _authorized(conn, parent)
        if not native(target) or routes(conn).get(profile) is not auth:
            raise AuthorityRefusal('profile_mismatch')
        auth._require_admission_open()

    if cmd.action == 'find':
        return await _find(target, cmd.title)
    if cmd.action == 'start':
        ref, title, workspace = await _new(target, cmd, request, check, candidates)
    else:
        if not cmd.session_id or cmd.action not in ('status', 'continue', 'stop', 'steer', 'open'):
            raise AuthorityRefusal('invalid_params')
        title, workspace = await asyncio.to_thread(_existing, target, cmd.session_id,
                                                    parent.payload.get('text', ''), linked)
        ref = SessionRef(auth.profile_id, cmd.session_id)
        auth.authorize(target.actor, ref, 'session:read')
        if auth.sessions[ref.session_id].source.platform != Platform.LOCAL:
            raise AuthorityRefusal('permission_denied')
        if cmd.action == 'open':
            check()
            shown = linked or Link(parent.target_session_id, parent.principal_id, profile, auth.profile_id,
                                   ref.session_id, '', title, workspace, time.time(), state='link')
            book.reveal(shown)
            return {'session_id': ref.session_id, 'title': title, 'profile': profile, 'link_only': True}
        if cmd.action in ('stop', 'status'):
            check()
            return await _control(target, ref, cmd, linked)
        if workspace == 'cloud':
            if not live_workspace(auth, ref.session_id) or not await asyncio.to_thread(placement.can_resume, auth, ref):
                raise AuthorityRefusal('workspace_unavailable')
    check()
    link = Link(parent.target_session_id, parent.principal_id, profile, auth.profile_id, ref.session_id,
                request, title, workspace, time.time(), project=linked.project if linked else cmd.project,
                parent_admission=parent.admission_id if 'local_operator_v1' in parent.payload else '')
    return await _submit(target, link, cmd, book, linked)


def _ambiguous(cmd, links, parent, auth):
    # With multiple local outcomes the model's choice of a UUID is not itself
    # disambiguation. Require a user reference before mutating any of them.
    if cmd.action not in ('stop', 'steer', 'continue'):
        return False
    choices = [r for r in links if r.home == auth.profile_id and
               (cmd.action == 'continue' or r.state not in FINISHED)]
    if len(choices) < 2 or not any(r.session_id == cmd.session_id for r in choices):
        return False
    text = parent.payload.get('text', '').casefold()
    named = [r.session_id for r in choices if r.session_id.casefold() in text or r.title.casefold() in text]
    return named != [cmd.session_id]


def _resolve(cmd, links):
    candidates = [r for r in links if not cmd.profile or r.profile == cmd.profile]
    if cmd.session_id:
        if cmd.title and not any(r.session_id == cmd.session_id and r.title.casefold() == cmd.title.casefold()
                                 for r in candidates):
            raise AuthorityRefusal('invalid_params')
        return cmd
    needle = cmd.title.casefold()
    exact = [r for r in candidates if r.title.casefold() == needle]
    matches = exact or [r for r in candidates if needle in r.title.casefold()]
    if len(matches) != 1 or not needle:
        return {'error': 'ambiguous_thread' if matches else 'not_found',
                'threads': [r.view() for r in matches[:20]], 'ask_user': True}
    return replace(cmd, session_id=matches[0].session_id)


async def dispatch(conn, parent, args):
    cmd = Command.parse(args)
    auth = conn.authority
    allowed = routes(conn)
    if cmd.action == 'catalog':
        return await _catalog(allowed, auth)
    book = ledger(auth)
    links = await book.linked(parent.target_session_id, parent.principal_id)
    links = [r for r in links if r.profile in allowed and allowed[r.profile].profile_id == r.home]
    if cmd.action == 'list':
        return {'threads': [r.view() for r in links][:50]}
    if cmd.action == 'start' and cmd.session_id:
        raise AuthorityRefusal('invalid_params')
    if cmd.action in ('status', 'continue', 'stop', 'steer', 'open'):
        cmd = _resolve(cmd, links)
        if isinstance(cmd, dict):
            return cmd
        if _ambiguous(cmd, links, parent, auth):
            return {'error': 'ambiguous_thread', 'threads': [r.view() for r in links[:20]], 'ask_user': True}
    matches = [r for r in links if r.session_id == cmd.session_id and (not cmd.profile or cmd.profile == r.profile)]
    if len(matches) > 1:
        raise AuthorityRefusal('profile_mismatch')
    linked = matches[0] if matches else None
    profile = cmd.profile or (linked.profile if linked else served_profile_name(auth.profile_id))
    if profile not in allowed:
        raise AuthorityRefusal('profile_mismatch')
    target = conn._sibling_for(profile) or conn
    if target.authority is not allowed[profile] or not native(target):
        raise AuthorityRefusal('permission_denied')
    # Hash the resolved target, not the alternative spelling used to find it.
    resolved = replace(cmd, profile=profile, title='') if cmd.session_id else cmd
    request = _request_id(parent, resolved)
    if prior := (await book.read()).get(request):
        return {'error': prior.refusal} if prior.refusal else dict(prior.view(), existing=True)
    if cmd.action == 'start':
        # A repeated instruction after the main chat reconnected gets the existing
        # handle, not a second worktree. Do not guess whether to change its brief.
        for item in links:
            if (item.profile == profile and item.state not in FINISHED
                    and item.title.casefold() == cmd.title.casefold() and item.project == cmd.project):
                return dict(item.view(), existing=True, submitted=False)
    if cmd.action == 'start' and sum(r.state not in FINISHED for r in links) >= 10:
        raise AuthorityRefusal('session_busy')
    candidates = []
    if target.authority is not auth and cmd.project.startswith('mapped:'):
        candidates = await asyncio.to_thread(placement.projects)
    async with async_owner_scope(target.authority):
        return await _run(conn, parent, target, profile, cmd, linked, book, request, candidates)
