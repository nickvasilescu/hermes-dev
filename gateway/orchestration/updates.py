"""Worker receipts: update only the active, same-owner Inbox admission.

The tool cannot address a recipient. Progress replaces the last milestone;
verification is provisional until the FIFO settles successfully.
"""
import asyncio
import contextvars

from agent.redact import redact_sensitive_text
from gateway.orchestration.ledger import FINISHED, ledger
from gateway.session_authorities import async_owner_scope
from gateway.session_persistence import authority_persistence


def clean(text):
    return redact_sensitive_text(' '.join(text.split()), force=True, redact_url_credentials=True)


async def _record(auth, sid, generation, kind, text):
    async with async_owner_scope(auth):
        book = ledger(auth)
        live = auth.sessions.get(sid)
        if not live or auth.executing.get(sid) != generation:
            return {'error': 'stale_generation'}
        claim = live.event_stream.execution.get('admission_id')
        row = await asyncio.to_thread(authority_persistence(auth).admissions.get, admission_id=claim)
        async with book.poll:
            link = (await book.read()).get(row.request_id) if row else None
            if (not link or link.home != auth.profile_id or link.session_id != sid or link.state in FINISHED
                    or link.subject != row.principal_id or row.status != 'started' or row.generation != generation
                    or auth.executing.get(sid) != generation):
                return {'error': 'not_linked'}
            if (link.disposition, link.milestone) != (kind, text):
                await book.save(link, disposition=kind, milestone=text, summary='')
            return {'recorded': True}


def update_callback(authority, sid, generation):
    live = getattr(authority, 'sessions', {}).get(sid)
    if not live or not getattr(live.event_stream, 'inbox_updates', False):
        return None
    loop = authority._loop

    def invoke(args):
        if (not isinstance(args, dict) or args.keys() - {'kind', 'summary', 'evidence'}
                or any(not isinstance(v, str) or len(v) > 300 for v in args.values())):
            return {'error': 'invalid_params'}
        kind = args.get('kind')
        summary, evidence = clean(args.get('summary', '')), clean(args.get('evidence', ''))
        if not summary or kind not in ('progress', 'verified', 'blocked', 'failed', 'review'):
            return {'error': 'invalid_params'}
        if kind == 'verified' and not evidence:
            return {'error': 'verification_evidence_required'}
        text = summary + (' · ' + evidence if evidence else '')
        try:
            future = contextvars.Context().run(asyncio.run_coroutine_threadsafe,
                                               _record(authority, sid, generation, kind, text), loop)
            return future.result(timeout=10)
        except (TimeoutError, OSError, RuntimeError):
            return {'error': 'not_confirmed'}

    return invoke
