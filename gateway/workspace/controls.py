"""Native, session-owned workspace RPCs. The client never chooses a VM, root or route."""
import asyncio
from dataclasses import dataclass
from functools import partial
import json

from urllib.parse import urlsplit

from gateway.config import Platform
from gateway.session_context import scoped_session_key
from gateway.session_local_recovery import local_adapter_map
from gateway.session_persistence import authority_persistence
from gateway.session_policy import policy_scope, restore_policy
from gateway.session_runtime_workers import track_mutation
from gateway.workspace import binding
from persistence.core.errors import AuthorityRefusal


_CLEANUP = {'check_cleanup', 'retire'}
_EXCLUSIVE = _CLEANUP | {'ship', 'pause'}
_ACTIONS = _EXCLUSIVE | {'preview', 'review', 'read', 'list', 'status', 'terminal_io', 'terminal_close', 'terminal_open'}


def has_target(request_json):
    return 'execution_target' in json.loads(request_json)


def live_workspace(authority, sid):
    """Scheduling hint only. The worker still checks the durable receipt under both gates.

    A settlement pause or another socket's shielded worker can take the gates even *after*
    dispatch starts. Use the owner's frozen selection, not a snapshot of who holds a lock.
    """
    live = authority.sessions.get(sid)
    if live is None or getattr(live.source, 'platform', None) != Platform.LOCAL:
        return False
    adapter = local_adapter_map(authority).get(Platform.LOCAL)
    policy = adapter.policies.get(live.source.chat_id) if adapter is not None else None
    return policy is not None and has_target(policy.request_json)


def handlers(connection):
    return {'workspace.targets': partial(targets, connection), 'workspace.usage': partial(usage, connection),
            'session.workspace': partial(workspace, connection)}


def _desktop(connection):
    if not (connection.native_owner and getattr(connection.transport, 'desktop_local', False)
            and connection.actor.profile_id == connection.authority.profile_id
            and 'session:create' in connection.actor.capabilities):
        raise AuthorityRefusal('permission_denied')


async def targets(connection, ref, params):
    _desktop(connection)
    if not isinstance(params.get('cwd'), str):
        raise AuthorityRefusal('invalid_params')
    return {'targets': await asyncio.to_thread(binding.available, params['cwd'])}


async def usage(connection, ref, params):
    _desktop(connection)
    return {'providers': await asyncio.to_thread(binding.usage)}


def _check(action, params):
    if not isinstance(action, str) or action not in _ACTIONS:
        raise AuthorityRefusal('invalid_params')
    if action == 'preview' and not (type(params.get('port')) is int and 1024 <= params['port'] <= 65535):
        raise AuthorityRefusal('invalid_params', field='port')
    if action == 'ship' and not (params.get('title') and params.get('revision')):
        raise AuthorityRefusal('invalid_params')
    if action == 'retire' and not (params.get('sandbox_id') and params.get('revision')):
        raise AuthorityRefusal('invalid_params')


async def workspace(connection, ref, params):
    _desktop(connection)
    authority = connection.authority
    authority._require_admission_open()
    _check(params.get('action'), params)
    if not isinstance(ref.session_id, str) or not ref.session_id:
        raise AuthorityRefusal('invalid_params')
    authority.authorize(connection.actor, ref, 'session:control')
    sid = ref.session_id
    # A disconnect must not drop the fence while a worker is still shipping or pausing.
    task = track_mutation(authority, _run(authority, sid, authority.sessions[sid], params))
    return await asyncio.shield(task)


@dataclass
class _Confirmation:
    # Single-use, held by the live owner only. Never send a provider generation to the client.
    checked: tuple | None = None


async def _run(authority, sid, live, params):
    from gateway.pr_watch import session_blockers
    async with live.claim_gate, live.mutation_lock:
        if authority.sessions.get(sid) is not live:
            raise AuthorityRefusal('not_found')
        if params['action'] in _EXCLUSIVE and session_blockers(authority, sid, live.route):
            raise AuthorityRefusal('session_busy')
        confirmation = None
        if params['action'] in _CLEANUP:
            confirmation = getattr(live, '_workspace_confirmation', None) or _Confirmation()
            live._workspace_confirmation = None
        result = await asyncio.to_thread(_operate, authority, sid, live.route, params, confirmation)
        if params['action'] == 'check_cleanup' and result['status'] == 'recoverable':
            live._workspace_confirmation = confirmation
        return result


def _operate(authority, sid, route, params, confirmation):
    from tools.terminal_tool import _qualify_task_key, _resolve_container_task_id
    store = authority_persistence(authority)
    try:
        receipt = store.bindings.receipt(sid)
        policy = restore_policy(receipt.policy)
        if not has_target(policy.request_json) or route != receipt.route:
            raise AuthorityRefusal('invalid_params', field='execution_target')
        with scoped_session_key(route), policy_scope(policy, authority=authority):
            provider, target = binding.resolve(policy)
            key = _resolve_container_task_id(None)
            if key != _qualify_task_key('session:' + route):
                raise AuthorityRefusal('workspace_unavailable')
            if params.get('_settled_only') and not _settled(store, receipt):
                return {'status': 'cancelled'}
            if confirmation is not None:
                return _cleanup(provider, target, key, params, store, receipt, confirmation)
            return _dispatch(provider, target, key, params, store, sid)
    except AuthorityRefusal:
        raise
    except Exception:  # health: allow BLE001 -- plugin exceptions can include private URLs and terminal input
        raise AuthorityRefusal('workspace_unavailable', field='action',
                               detail='Sandbox operation failed. Inspect the workspace before retrying.') from None


def _settled(store, receipt):
    # A send reopens the chat without clearing settled_at. Don't apply the sidebar's
    # clock-skew grace period to an operation that could discard the disk.
    if store.bindings.receipt(receipt.session_id) != receipt:
        return False
    row = store.sessions.get(receipt.current_target)
    return (row is not None and row.settled_at is not None
            and (row.last_user_message_at is None or row.last_user_message_at <= row.settled_at))


def _pause(provider, key):
    from terminal_backends.lifecycle import cleanup_vm
    cleanup_vm(key)
    return provider.desktop_pause(key)


def _environment(provider, key, action):
    from terminal_backends.lifecycle import ensure_task_env, get_active_env
    if action in ('terminal_io', 'terminal_close') and get_active_env(key) is None:
        # A stale poll or component unmount must not wake a settled workspace.
        raise AuthorityRefusal('workspace_unavailable')
    env = ensure_task_env(key)
    if (getattr(env, '_hermes_backend_name', None) != provider.name or env.is_local
            or env.uses_host_filesystem):
        raise AuthorityRefusal('workspace_unavailable')
    return env


def _dispatch(provider, target, key, params, store, sid):
    from gateway.workspace.checkout import operate
    from gateway.workspace.terminal import terminal
    action = params['action']
    if action == 'status':
        return provider.desktop_status(key)
    if action == 'pause':
        return _pause(provider, key)
    env = _environment(provider, key, action)
    if action.startswith('terminal_'):
        return terminal(env, action, params, target)
    if action == 'preview':
        url = provider.desktop_preview(key, params['port'])['url']
        parsed = urlsplit(url)
        if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password:
            raise ValueError
        return {'url': url}
    result = operate(env, action, params, _checkout(provider.desktop_status(key), target))
    if action == 'ship':
        from gateway.session_pr_links import apply_pr_link
        url = result['url']
        apply_pr_link(store, sid, 'link', target['repository'], int(url.rsplit('/', 1)[1]), url=url, source='ship')
    return result


def _checkout(status, target):
    if any(status[k] != target[k] for k in ('repository', 'base')) or not status.get('sandbox_id'):
        raise ValueError
    return dict(target, branch=status['branch'])


def _require_settled(store, receipt):
    if not _settled(store, receipt):
        raise AuthorityRefusal('invalid_params', field='action', detail='Settle this chat first.')


def _require_paused(state, vm, checkout):
    if (state['status'] != 'paused' or state['sandbox_id'] != vm
            or _checkout(state, checkout) != checkout):
        raise ValueError


def _snapshot_proof(disk, vm, checkout):
    from gateway.workspace.checkout import operate
    env = disk.environment
    generation = disk.generation
    if (disk.sandbox_id != vm or not isinstance(generation, str) or not generation
            or not callable(disk.retire) or env.is_local is not False or env.uses_host_filesystem is not False):
        raise ValueError
    proof = operate(env, 'recoverable', {}, checkout)
    if disk.sandbox_id != vm or disk.generation != generation:
        raise ValueError
    return generation, proof


def _cleanup(provider, target, key, params, store, receipt, confirmation):
    """Only a trusted provider can fence the disk against guest and external writers.

    desktop_retirement_snapshot(key, sandbox_id) must yield the sandbox_id, a
    nonempty generation string stable only while that disk stays paused and
    unchanged, and an isolated remote environment for it. Never resume the guest.
    Its retire() must atomically refuse a changed mapping, resume or new disk
    generation and delete only that snapshot's source. Release on context exit.
    """
    retiring = params['action'] == 'retire'
    snapshot = getattr(provider, 'desktop_retirement_snapshot', None)
    if not callable(snapshot):
        if retiring:
            raise AuthorityRefusal('workspace_unavailable', field='action')
        return {'status': 'retirement_unavailable'}
    state = provider.desktop_status(key)
    checkout = _checkout(state, target)
    vm = state['sandbox_id']
    if not isinstance(vm, str) or (retiring and (vm != params['sandbox_id'] or not confirmation.checked)):
        raise ValueError
    _require_settled(store, receipt)
    if not retiring and state['status'] != 'paused':
        state = _pause(provider, key)
    _require_paused(state, vm, checkout)
    with snapshot(key, vm) as disk:
        # Never reuse a live checkout's proof, even after a successful check_cleanup.
        generation, proof = _snapshot_proof(disk, vm, checkout)
        checked = (receipt.current_target, key, vm, generation, checkout, proof)
        _require_paused(provider.desktop_status(key), vm, checkout)
        _require_settled(store, receipt)
        if not retiring:
            confirmation.checked = checked
            return dict(proof, sandbox_id=vm, status='recoverable')
        if checked != confirmation.checked or params['revision'] != proof['revision']:
            raise ValueError
        return disk.retire()
