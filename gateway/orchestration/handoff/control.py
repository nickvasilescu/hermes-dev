"""Native-only RPC. Scope is derived from authenticated routes, not tool arguments."""
from gateway.orchestration.bridge import canonical, native
from gateway.orchestration.handoff.state import Desk, Scope
from gateway.orchestration.handoff.transport import configured
from gateway.session_contract import SessionRef
from gateway.session_persistence import authority_persistence
from persistence.core.errors import AuthorityRefusal


def desk(auth):
    if not hasattr(auth, '_computer_desk'):
        root = authority_persistence(auth).scope.profile_dir
        auth._computer_desk = Desk(root, configured())
    return auth._computer_desk


def authorize(conn, ref):
    auth, actor = conn.authority, conn.actor
    if not native(conn) or ref.profile_id != auth.profile_id or not canonical(
            auth, ref.session_id, actor.subject, 'session:operator' in actor.capabilities):
        raise AuthorityRefusal('permission_denied')
    for cap in ('session:read', 'session:control', 'session:respond'):
        auth.authorize(actor, ref, cap)
    auth._require_admission_open()
    return Scope(str(auth.profile_id), ref.session_id, actor.subject)


async def request(conn, row, generation, args):
    auth, sid = conn.authority, row.target_session_id
    ref = SessionRef(auth.profile_id, sid)
    scope = authorize(conn, ref)
    if set(args) != {'action', 'step'} or row.principal_id != scope.subject:
        raise AuthorityRefusal('permission_denied')

    def current():
        live = auth.sessions.get(sid)
        return bool(native(conn) and live and auth.executing.get(sid) == generation
                    and live.event_stream.execution.get('admission_id') == row.admission_id)

    try:
        return await desk(auth).wait(scope, row.admission_id, args['step'], current)
    except (AuthorityRefusal, OSError):
        if auth.executing.get(sid) == generation:
            await auth.interrupt(conn.actor, ref, generation)
        raise


async def dispatch(store, scope, client, params):
    stream = None
    if params['action'] != 'view':
        stream = await store.act(scope, params.get('id'), params['action'], client)
    return dict(card=await store.view(scope, client), stream=stream)


async def computer(conn, ref, params):
    scope = authorize(conn, ref)
    client = conn.actor.transport_id
    store = desk(conn.authority)
    if any(params.get(k) for k in ('thread_id', 'run_id', 'request_id', 'binding')):
        from gateway.orchestration.handoff.worker import worker
        return await worker(conn, ref, params, scope, store)
    result = await dispatch(store, scope, client, params)
    authorize(conn, ref)
    return result
