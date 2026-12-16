"""Milestones are invalidations, never receipts. Always reconcile the original run from T3."""
import logging
import time

from gateway.orchestration.ledger import Link
from gateway.orchestration.monitor import _report
from gateway.orchestration.t3.links import Links, digest
from gateway.orchestration.t3.photon import deliver
from gateway.orchestration.t3.portal import lock, read
from gateway.orchestration.t3.transport import Client, Refused, Settings
from gateway.orchestration.updates import clean
from gateway.session_authorities import async_owner_scope, served_profile_name
from gateway.session_persistence import authority_persistence

logger = logging.getLogger(__name__)


async def _observe(auth, client, book, link):
    view, run = await read(client, book, link)
    state = view['state']
    if (run['id'] != link['run'] or state not in ('blocked', 'interrupted', 'completed', 'failed')
            or view['settled'] or view['snoozed'] or (view['queued'] and state != 'blocked')):
        return
    if state == 'blocked':
        view, run = await read(client, book, link, detail=True)
        if view['state'] != state or not view['requests'] or run['id'] != link['run']:
            return
    notice = digest(link['key'], run['id'], state, [r['id'] for r in view['requests']])
    if notice in (link.get('reported'), link.get('attempted')):
        return
    origin, owner = link['origin'], link['owner']
    if origin['kind'] == 'photon':
        sent = await deliver(auth, book, link, view, notice)
    else:
        note = Link(owner['parent'], owner['subject'], served_profile_name(auth.profile_id), auth.profile_id,
                    link['thread'], notice, clean(view['title'][:110]), 'worktree', time.time(), state=state,
                    parent_admission=origin['admission'])
        sent = await _report(auth, note, 'Open the T3 thread in Inbox to review.')
    if sent:
        link['reported'] = notice
        book.save()


async def reconcile(auth):
    root = authority_persistence(auth).scope.profile_dir
    if not (root / 't3-links.json').is_file() or lock(auth).locked():
        return
    try:
        async with async_owner_scope(auth), lock(auth):
            settings = Settings.load(root)
            book = Links(root, settings)
            links = [r for r in book.rows.values() if r.get('thread') and r.get('run')
                     and r['origin']['kind'] in ('bot', 'photon') and r['owner']['home'] == str(auth.profile_id)
                     and r['owner']['environment'] == settings.environment]
            if not links:
                return
            async with Client(settings) as client:
                cursors = auth.__dict__.setdefault('_t3_cursors', {})
                for event in ('thread.run_settled', 'thread.needs_input'):
                    try:
                        result = await client.events(event, cursors.get(event))
                        cursors[event] = result['cursor']
                    except Refused:
                        cursors.pop(event, None)
                for link in links:
                    try:
                        await _observe(auth, client, book, link)
                    except Exception as exc:  # health: allow BLE001 -- one unreachable task must not starve other owners
                        logger.warning('T3 receipt deferred (%s)', type(exc).__name__)
    except Exception as exc:  # health: allow BLE001 -- optional service; never log credentials or stop legacy reconciliation
        logger.warning('T3 unavailable (%s)', type(exc).__name__)
