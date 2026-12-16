"""One live task waiter per request. Receipts survive a restart; waiters never do."""
import asyncio
import json
import secrets
import time
from dataclasses import asdict, dataclass

from gateway.orchestration.t3.links import digest
from persistence.core.errors import AuthorityRefusal
from utils.files import atomic_json_write

ACTIVE = {'pending', 'controlling', 'unsupported'}
# No agent-authored HTML, URLs, login prompts, freeform answers or secrets.
STEPS = {'layout': 'Choose the layout you prefer, then save the preview.',
         'color': 'Choose a color for the sample, then apply it.',
         'private': 'Private entry is unavailable. Do not enter credentials.'}
SKIP = 'Skipped. Do not retry this step. Find a safe alternative or explain the blocker.'
DONE = 'Control returned. A fresh safety check passed; the intended outcome is not confirmed. Verify it first. Continue from the current state. Do not repeat completed steps. No other action was approved.'


@dataclass(frozen=True)
class Scope:
    profile: str
    parent: str
    subject: str
    environment: str = ''
    thread: str = ''
    run: str = ''
    request: str = ''
    binding: str = ''


class Desk:
    def __init__(self, root, broker=None):
        self.path = root / 'computer-requests.json'
        self.broker = broker
        self.lock = asyncio.Lock()
        self.clients = {}
        self.checks = {}
        try:
            data = json.loads(self.path.read_text(encoding='utf-8-sig'))
            self.rows = data['rows']
            self.seen = set(data['seen'])
        except FileNotFoundError:
            self.rows = {}
            self.seen = set()
        for row in self.rows.values():
            if row['status'] in ACTIVE:
                row['status'] = 'interrupted'
        if self.rows:
            self.save()

    def save(self):
        atomic_json_write(self.path, dict(rows=self.rows, seen=sorted(self.seen)), mode=0o600, fsync_dir=True)

    async def offer(self, scope, admission, step, check):
        key = digest(asdict(scope))
        async with self.lock:
            old = self.rows.get(key)
            receipt = digest(key, admission)
            if not admission or receipt in self.seen:
                raise AuthorityRefusal('stale_request')
            if step not in STEPS or not check() or (old and old['status'] in ACTIVE):
                raise AuthorityRefusal('stale_request')
            row = dict(id=secrets.token_hex(20), admission=digest(admission), step=step,
                       status='unsupported', expires=time.time() + 600, computer='')
            self.seen.add(receipt)
            self.clients.pop(key, None)
            self.checks[key] = check
            self.rows[key] = row
            self.save()
            if self.broker and step != 'private' and self.broker.allows(scope, step):
                row['computer'] = self.broker.computer
                try:
                    await self.broker.call(row, 'reserve')
                except AuthorityRefusal:
                    row['computer'] = ''
                else:
                    row['status'] = 'pending'
            self.save()
            return row

    async def wait(self, scope, admission, step, check):
        row = await self.offer(scope, admission, step, check)
        try:
            while True:
                await asyncio.sleep(.25)
                await self.view(scope)
                if row['status'] not in ACTIVE:
                    break
            if row['status'] not in ('skipped', 'done') or not check():
                raise AuthorityRefusal('interrupted')
            return dict(status=row['status'], instruction=SKIP if row['status'] == 'skipped' else DONE)
        finally:
            if row['status'] in ACTIVE:
                await self.cancel(scope, row['id'])

    async def cancel(self, scope, request=None):
        async with self.lock:
            row = self.rows.get(digest(asdict(scope)))
            if row and (not request or request == row['id']) and row['status'] in ACTIVE:
                await self._close(row, 'interrupted')

    async def _close(self, row, status):
        # Persist a non-replayable tombstone BEFORE release or a provider response.
        row['status'] = 'interrupted'
        self.save()
        if row['computer']:
            if not self.broker:
                raise AuthorityRefusal('control_unavailable')
            await self.broker.call(row, status)
        if time.time() < row['expires'] and status != 'interrupted':
            self.save_terminal(row, status)

    def save_terminal(self, row, status):
        # The waiter must not see a successful outcome if durability failed.
        row['status'] = status
        try:
            self.save()
        except OSError:
            row['status'] = 'interrupted'
            raise

    async def _current(self, key):
        row = self.rows.get(key)
        if row and row['status'] in ACTIVE and (time.time() >= row['expires'] or not self.checks[key]()):
            await self._close(row, 'interrupted')
        return row

    async def view(self, scope, client=''):
        key = digest(asdict(scope))
        async with self.lock:
            row = await self._current(key)
            if not row:
                return None
            if self.broker and row['status'] == 'controlling' and self.clients.get(key) == client:
                try:
                    await self.broker.call(row, 'heartbeat')
                except AuthorityRefusal:
                    await self._close(row, 'interrupted')
            return dict(id=row['id'], status=row['status'], instruction=STEPS[row['step']],
                        computer=row['computer'], mine=self.clients.get(key) == client)

    async def act(self, scope, request, action, client):
        key = digest(asdict(scope))
        async with self.lock:
            row = await self._current(key)
            if not client or not row or row['id'] != request or row['status'] not in ACTIVE:
                raise AuthorityRefusal('stale_request')
            controlling = row['status'] == 'controlling'
            if controlling and self.clients.get(key) != client:
                raise AuthorityRefusal('permission_denied')
            if action == 'skip' or (action == 'done' and controlling):
                await self._close(row, 'done' if action == 'done' else 'skipped')
                return None
            if self.broker and row['status'] == 'pending' and action in ('watch', 'take'):
                stream = await self.broker.call(row, action)
                if not self.checks[key]() or time.time() >= row['expires']:
                    await self._close(row, 'interrupted')
                    raise AuthorityRefusal('stale_request')
                if action == 'take':
                    row['status'] = 'controlling'
                    self.clients[key] = client
                    self.save()
                return stream
            raise AuthorityRefusal('stale_request')