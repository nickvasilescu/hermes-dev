"""Single-loop isolated relay gate. Never mint an ordinary Orgo control grant."""
import asyncio
import os
import secrets
import time


class Gate:
    def __init__(self, computer, isolated, journal=None):
        self.computer = computer
        self.isolated = isolated
        self.journal = journal
        # Presence means interrupted, never permission to restore a controller.
        self.owner = 'quarantined' if journal and journal.exists() else None
        self.deadline = 0
        self.ticket = None
        self.pulse = 0
        self.control = False
        self.stream = None
        self.ready = False
        self.lock = asyncio.Lock()

    def reserve(self, owner, ttl):
        if self.owner or not owner or not self.isolated() or not 0 < ttl <= 600:
            raise ValueError('unavailable')
        if self.journal:
            self.journal.mkdir(mode=0o700)
            fd = os.open(self.journal.parent, os.O_RDONLY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        self.owner = owner
        self.deadline = time.monotonic() + ttl

    def valid(self, owner):
        now = time.monotonic()
        return bool(owner and self.owner == owner and now < self.deadline
                    and (not self.control or now < self.pulse) and self.isolated())

    def heartbeat(self, owner):
        if not self.valid(owner) or not self.control or (not self.ticket and not self.stream):
            raise ValueError('interrupted')
        self.pulse = time.monotonic() + 15

    async def issue(self, owner, control):
        async with self.lock:
            if not self.valid(owner) or self.control or (self.stream and not control):
                raise ValueError('busy')
            self.ticket = None
            await self.drop()
            if not self.valid(owner):
                raise ValueError('stale')
            self.pulse = time.monotonic() + 15
            self.control = control
            self.ticket_expires = time.monotonic() + 12
            self.ticket = secrets.token_urlsafe(32)
            return self.ticket

    def consume(self, token, control):
        if not (self.ticket and time.monotonic() < self.ticket_expires and control is self.control and self.valid(self.owner)
                and secrets.compare_digest(token, self.ticket)):
            return False
        self.ticket = None
        return True

    async def drop(self):
        self.ready = False
        task, self.stream = self.stream, None
        if task:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def release(self, owner, done, inspect=None, *, quarantine=False):
        async with self.lock:
            if not owner or self.owner != owner:
                raise ValueError('stale')
            connected = self.control and self.ready and self.stream and not self.stream.done()
            self.ticket = None
            await self.drop()
            if quarantine:
                self.deadline = 0
                return
            if not self.valid(owner):
                raise ValueError('interrupted')
            if done and not (connected and self.valid(owner) and inspect and await inspect() is True
                             and self.valid(owner)):
                raise ValueError('not_verified')
            if self.journal:
                self.journal.rmdir()
            self.owner = None
            self.control = False
