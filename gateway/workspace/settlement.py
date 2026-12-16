"""Pause, never discard, after a committed manual or PR-watcher settle."""
import asyncio
import logging

from gateway.session_authorities import owner_scope
from gateway.session_persistence import authority_persistence
from gateway.session_runtime_workers import track_mutation
from gateway.workspace.controls import _run, _settled, has_target
from persistence.core.errors import AuthorityRefusal

logger = logging.getLogger(__name__)


def after_settle(authority, sid):
    # No work in the sidebar writer's critical section. A compression tip's workspace belongs to its root.
    if getattr(authority, 'sessions', None) is not None:
        track_mutation(authority, _pause_if_settled(authority, sid))


def _saved(authority, sid):
    store = authority_persistence(authority)
    owner = store.bindings.lineage_owner(sid)
    if not store.bindings.binding_marks(owner).policy:
        return None
    receipt = store.bindings.receipt(owner)
    if not has_target(receipt.policy['request_json']):
        return None
    return owner if _settled(store, receipt) else None


async def _pause_if_settled(authority, sid):
    try:
        with owner_scope(authority):
            owner = await asyncio.to_thread(_saved, authority, sid)
            if not owner:
                return
            live = authority.sessions.get(owner)
            if live is None:
                # Restore publishes fresh admission and claim locks. There is no shared
                # fence while cold; rely on idle suspension rather than racing a restore.
                return
            if live.task and not live.task.done():
                # Recheck after the claim finishes: an undo or a new message can win meanwhile.
                live.task.add_done_callback(lambda _: after_settle(authority, sid) if not authority.retiring else None)
                return
            await _run(authority, owner, live, {'action': 'pause', '_settled_only': True})
    except AuthorityRefusal as exc:
        logger.warning('Workspace pause deferred (%s); idle timeout remains active', exc.reason)
    except Exception:  # health: allow BLE001 -- settlement already committed; do not expose provider details
        logger.warning('Could not confirm workspace pause; idle timeout remains active')
