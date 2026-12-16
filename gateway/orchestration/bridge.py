"""Bridge only live native Desktop submissions to owner-loop thread controls.

No grants are reconstructed from a stored client label, a prompt, or a viewer that
happens to have the conversation open. A DM or completion wake cannot fan out.
"""
import asyncio
import concurrent.futures
import contextvars
import logging
import weakref
from collections import OrderedDict

from gateway.config import Platform
from gateway.orchestration.ledger import ledger
from gateway.owner_identity import host_owner_subject, same_owner
from gateway.session_authorities import async_owner_scope, local_bots, served_profile_name
from gateway.session_contract import SessionRef
from gateway.session_persistence import authority_persistence
from gateway.session_policy import restore_policy
from persistence.core.errors import AuthorityRefusal

logger = logging.getLogger(__name__)


def _desktop(conn):
    # SSH also redeems a private interactive ticket. The Desktop client label selects
    # this surface *after* authentication; it never confers desktop_local powers.
    client = conn.client or {}
    return getattr(conn.transport, 'desktop_local', False) or (
        client.get('kind') == 'desktop' and client.get('name') == 'hermes-desktop')


def native(conn):
    return (conn is not None and conn.native_owner and not conn._identity.get('relayed_login')
            and conn._identity.get('provider') == 'local' and _desktop(conn)
            and not getattr(conn.transport, 'closed', False)
            and conn.authority.events.get(conn.actor.transport_id) is conn.transport
            and conn.actor.profile_id == conn.authority.profile_id
            and {'session:read', 'session:submit', 'session:create'} <= conn.actor.capabilities)


def remember_sender(conn, submission):
    if not native(conn):
        return
    senders = conn.authority.__dict__.setdefault('_desktop_senders', OrderedDict())
    key = (submission.ref.session_id, conn.actor.subject, submission.request_id)
    senders[key] = weakref.ref(conn)
    while len(senders) > 512:
        senders.popitem(last=False)


def _moved_parent(authority, row, binding, subject):
    # A copied store keeps the original UID and home in its hashed session ID.
    # Validate the original route, not just a matching title or a changed path.
    from gateway.session_local_recovery import owned_receipt
    if not (subject == host_owner_subject() and binding.profile_id != authority.profile_id
            and binding.principal_id.startswith('uid:') and binding.principal_id[4:].isdecimal()
            and row.hidden and row.source in ('local', 'gui') and binding.legacy_session_id is None):
        return False
    try:
        owned_receipt(authority, binding.session_id)
    except (ValueError, AuthorityRefusal):
        return False
    return True


def operator_input(auth, sid, subject, row):
    return (row is not None and row.target_session_id == sid and row.principal_id == subject
            and row.payload.get('local_operator_v1') == {
                'profile_id': auth.profile_id, 'session_id': sid, 'principal_id': subject})


def canonical(authority, sid, subject, operator=False):
    store = authority_persistence(authority)
    row = store.sessions.get_by_title('Bot Chat')
    if row is None or authority.logical_owner(row.session_id) != sid:
        return False
    binding = store.bindings.receipt(sid)
    if binding is None:
        return False
    policy = restore_policy(binding.policy)
    if policy.safe_mode or policy.ignore_user_config:
        return False
    return same_owner(binding.principal_id, subject) or (
        operator and policy.source == 'gui' and _moved_parent(authority, row, binding, subject))


def routes(conn):
    auth = conn.authority
    cross = (getattr(conn.transport, 'desktop_local', False) and conn.host_scoped
             and served_profile_name(auth.profile_id) == 'default')
    return {bot.name: bot.authority for bot in local_bots(auth.runner) if not bot.problem and not bot.retiring
            and (cross or bot.authority is auth) and not getattr(bot.authority, 'retired', False)}


async def work_threads(connection, ref, params):
    if not native(connection):
        raise AuthorityRefusal('permission_denied')
    auth, actor = connection.authority, connection.actor
    parent = await asyncio.to_thread(auth.logical_owner, ref.session_id)
    operator = 'session:operator' in actor.capabilities
    if not parent or not await asyncio.to_thread(canonical, auth, parent, actor.subject, operator):
        raise AuthorityRefusal('not_found')
    allowed = routes(connection)
    book = ledger(auth)
    rows = await book.linked(parent, actor.subject)
    return {'threads': list(book.views(parent, actor.subject, allowed, rows))[:50]}


async def _request(auth, sid, generation, args):
    from gateway.orchestration.dispatch import dispatch
    async with async_owner_scope(auth):
        live = auth.sessions.get(sid)
        if not live or live.source.platform != Platform.LOCAL or auth.executing.get(sid) != generation:
            raise AuthorityRefusal('stale_generation')
        claim = live.event_stream.execution['admission_id']
        db = authority_persistence(auth)
        row = await asyncio.to_thread(db.admissions.get, admission_id=claim)
        if row is None or row.status != 'started' or row.generation != generation:
            raise AuthorityRefusal('stale_generation')
        sender = getattr(auth, '_desktop_senders', {}).get((sid, row.principal_id, row.request_id))
        conn = sender() if sender else None
        if conn is None or not native(conn):
            raise AuthorityRefusal('permission_denied')
        operator = 'session:operator' in conn.actor.capabilities and operator_input(auth, sid, conn.actor.subject, row)
        if not await asyncio.to_thread(canonical, auth, sid, row.principal_id, operator):
            raise AuthorityRefusal('permission_denied')
        auth.authorize(conn.actor, SessionRef(auth.profile_id, sid), 'session:submit')
        if isinstance(args, dict) and args.get('action') == 'computer':
            from gateway.orchestration.handoff.control import request
            return await request(conn, row, generation, args)
        async with ledger(auth).dispatch:
            if auth.executing.get(sid) != generation or not native(conn):
                raise AuthorityRefusal('stale_generation')
            if isinstance(args, dict) and (str(args.get('action')).strip() in ('start', 'catalog', 'list') or args.get('thread_id')):
                from gateway.orchestration.t3.portal import bot

                def check():
                    if auth.executing.get(sid) != generation or not native(conn):
                        raise AuthorityRefusal('stale_generation')
                    auth.authorize(conn.actor, SessionRef(auth.profile_id, sid), 'session:submit')
                    auth._require_admission_open()

                return await bot(conn, row, args, check)
            return await dispatch(conn, row, args)


def callback(authority, sid, generation):
    loop = getattr(authority, '_loop', None)
    if loop is None or not getattr(authority, '_desktop_senders', None):
        return None

    def invoke(args):
        # Never carry the parent's frozen terminal, secret or profile scope into a sibling.
        try:
            future = contextvars.Context().run(asyncio.run_coroutine_threadsafe,
                                               _request(authority, sid, generation, args), loop)
            return future.result(timeout=620 if isinstance(args, dict) and args.get('action') == 'computer' else 90)
        except concurrent.futures.TimeoutError:
            return {'error': 'Dispatch not confirmed. Check list before retrying; it may still finish.'}
        except AuthorityRefusal as exc:
            return {'error': exc.reason}
        except Exception as exc:  # health: allow BLE001 -- never return provider or filesystem diagnostics to the model
            logger.warning('Work thread operation refused (%s)', type(exc).__name__)
            return {'error': 'Work thread unavailable. Check the Inbox before retrying.'}

    return invoke
