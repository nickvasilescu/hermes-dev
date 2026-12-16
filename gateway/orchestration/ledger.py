"""One writer per profile (the gateway owner). Store links, never prompts or worker transcripts."""
from __future__ import annotations

import asyncio
import json
import time
from dataclasses import asdict, dataclass, replace
from pathlib import Path

from gateway.session_completion_notes import _producer
from gateway.session_persistence import authority_persistence
from utils import atomic_json_write

FINISHED = {'completed', 'failed', 'stopped', 'review'}


@dataclass(frozen=True)
class Link:
    parent: str
    subject: str
    profile: str
    home: str
    session_id: str
    request: str
    title: str
    workspace: str
    updated_at: float
    state: str = 'starting'
    notice: str = ''
    pause: str = ''
    refusal: str = ''
    project: str = ''
    milestone: str = ''
    disposition: str = ''
    summary: str = ''
    reported: bool = False
    parent_admission: str = ''

    def view(self):
        return dict(session_id=self.session_id, profile=self.profile, title=self.title,
                    workspace=self.workspace, state=self.state, updated_at=self.updated_at,
                    summary=self.summary or (self.milestone if self.disposition == 'progress' else ''),
                    reported=self.reported, verified=self.state == 'completed' and self.disposition == 'verified',
                    receipt=self.request)

    @property
    def pending(self):
        return self.notice != 'transferred' and (self.state not in FINISHED or self.notice != self.state)


def linked_admission(store, link):
    row = store.admissions.find(principal_id=link.subject, session_id=link.session_id, request_id=link.request)
    if row is None or row.outcome != 'completed':
        return row
    # An async fan-out's initial turn acknowledges dispatch. Follow its result turns,
    # but never quote an unrelated prompt, DM or later human conversation back to the parent.
    for candidate in store.admissions.list(session_id=link.session_id, pending_only=False):
        if candidate.seq <= row.seq or candidate.outcome in ('steered', 'steering'):
            continue
        descriptor = candidate.payload.get('local_automation_v1') or {}
        if _producer(descriptor.get('identity')) != 'async_delegation':
            break
        row = candidate
    return row


class Ledger:
    def __init__(self, path: Path):
        self.path = path
        self.lock = asyncio.Lock()
        self.dispatch = asyncio.Lock()
        self.poll = asyncio.Lock()
        self.rows = None
        self.reveals = {}

    def reveal(self, link):
        # A short-lived navigation affordance is not an admission, control link,
        # notification or authorization to steer an otherwise unrelated session.
        self.reveals[link.parent, link.subject] = (time.monotonic() + 120, link)

    def views(self, parent, subject, allowed, rows):
        until, reveal = self.reveals.get((parent, subject), (0, None))
        visible = {(r.home, r.session_id): r for r in rows if r.profile in allowed
                   and allowed[r.profile].profile_id == r.home}
        if reveal and time.monotonic() < until and reveal.profile in allowed and (
                allowed[reveal.profile].profile_id == reveal.home):
            row = visible.pop((reveal.home, reveal.session_id), reveal)
            yield dict(row.view(), requested=True)
        yield from (row.view() for row in visible.values())

    def _load(self):
        try:
            data = json.loads(self.path.read_text(encoding='utf-8-sig'))
        except FileNotFoundError:
            return {}
        return {item['request']: Link(**item) for item in data}

    async def read(self):
        if self.rows is None:
            async with self.lock:
                if self.rows is None:
                    self.rows = await asyncio.to_thread(self._load)
        return self.rows

    async def save(self, row, **changes):
        await self.read()
        async with self.lock:
            assert self.rows is not None
            current = self.rows.get(row.request, row)
            updated = replace(current, updated_at=time.time(), **changes) if changes else current
            rows = {**self.rows, row.request: updated}
            await asyncio.to_thread(atomic_json_write, self.path, [asdict(item) for item in rows.values()],
                                    mode=0o600, fsync_dir=True)
            self.rows = rows
            return updated

    async def linked(self, parent, subject):
        rows = await self.read()
        latest = {(r.home, r.session_id): r for r in rows.values() if r.parent == parent and r.subject == subject
                  and r.notice not in ('transferred', 'steering')}
        return sorted(latest.values(), key=lambda item: (item.pending, item.updated_at), reverse=True)


def ledger(authority) -> Ledger:
    if not hasattr(authority, '_work_thread_ledger'):
        home = authority_persistence(authority).scope.profile_dir
        authority._work_thread_ledger = Ledger(home / 'work-threads.json')
    return authority._work_thread_ledger
