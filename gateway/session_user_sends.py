"""A person's send stamps the conversation's ``last_user_message_at``.

Only ``prompt.submit`` from an attached viewer (Desktop, Ink, the classic CLI) reaches here. Wakes
the owner admits itself (background results, ``/loop`` and heartbeat ticks, cron, the PR watcher)
go through producer admission and never stamp it, which is how Desktop tells an automatic wake
(``last_active`` moves) from a person coming back to a settled chat (``last_user_message_at`` moves).
"""
import asyncio
import logging
import time

from persistence.core.errors import STORE_FAILURES

from gateway.session_persistence import authority_persistence

logger = logging.getLogger(__name__)


def _stamp(authority, session_id, at):
    from gateway.session_viewer_close import _physical_target
    try:
        authority_persistence(authority).sessions.stamp_user_message(_physical_target(authority, session_id), at)
    except STORE_FAILURES as exc:  # the turn is admitted either way; the stamp is sidebar metadata
        logger.warning('could not stamp last_user_message_at for %s: %s', session_id, exc)


async def stamp_person_send(authority, session_id):
    await asyncio.to_thread(_stamp, authority, session_id, time.time())
