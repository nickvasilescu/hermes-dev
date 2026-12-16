"""Seed a real pre-cutover admission for legacy continuity and ownership tests only."""
import time

from gateway.orchestration import placement
from gateway.orchestration.bridge import native, routes
from gateway.orchestration.dispatch import Command, _request_id, _submit
from gateway.orchestration.ledger import FINISHED, Link, ledger
from gateway.session_authorities import async_owner_scope, served_profile_name
from gateway.session_local_title import title_new_session, validate_title
from gateway.session_persistence import authority_persistence
from persistence.core.errors import AuthorityRefusal


async def seed(conn, sid, args):
    auth = conn.authority
    allowed = routes(conn)
    candidates = placement.projects() if len(allowed) > 1 else []
    if args['action'] == 'catalog':
        agents = []
        for profile, target in allowed.items():
            async with async_owner_scope(target):
                projects = placement.catalog(candidates if target is not auth else [])
                agents.append(dict(profile=profile, projects=projects))
        return dict(agents=agents)
    cmd = Command.parse(args)
    profile = cmd.profile or served_profile_name(auth.profile_id)
    if not native(conn) or profile not in allowed:
        return dict(error='permission_denied')
    parent = authority_persistence(auth).admissions.get(admission_id=auth.sessions[sid].event_stream.execution['admission_id'])
    key = _request_id(parent, cmd)
    book = ledger(auth)
    rows = await book.linked(sid, parent.principal_id)
    for item in rows:
        if item.request == key or (item.state not in FINISHED and item.title == cmd.title and item.profile == profile):
            return dict(error=item.refusal) if item.refusal else dict(item.view(), existing=True)
    target = conn._sibling_for(profile) or conn
    try:
        async with async_owner_scope(target.authority):
            workspace = cmd.workspace or ('worktree' if cmd.project else 'local')
            params = placement.placement(cmd.project, workspace, key, candidates)
            ref = await target._create(params, None, attach=False)
            title = validate_title(cmd.title[:110])
            title_new_session(target.authority, ref, title)
            link = Link(sid, parent.principal_id, profile, target.authority.profile_id, ref.session_id,
                        key, title, workspace, time.time(), project=cmd.project,
                        parent_admission=parent.admission_id if 'local_operator_v1' in parent.payload else '')
            return await _submit(target, link, cmd, book, None)
    except AuthorityRefusal as exc:
        return dict(error=exc.reason)
