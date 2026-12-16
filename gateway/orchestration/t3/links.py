"""Profile owner-loop receipts only. Never persist prompts, titles, cards or provider output."""
import hashlib
import json
from dataclasses import dataclass

from gateway.orchestration.t3.transport import Refused, read_private, write_private


def digest(*parts):
    return hashlib.sha256(json.dumps(parts, sort_keys=True).encode()).hexdigest()


@dataclass(frozen=True)
class Owner:
    home: str
    parent: str
    subject: str
    environment: str


@dataclass(frozen=True)
class Origin:
    kind: str
    admission: str = ''
    stamp: str = ''
    line: str = ''


class Links:
    def __init__(self, root, settings):
        self.path = root / 't3-links.json'
        self.client = digest(settings.mcp)
        try:
            self.rows = read_private(self.path)
        except FileNotFoundError:
            self.rows = {}

    def save(self):
        write_private(self.path, self.rows)

    def owned(self, owner, origin):
        return [r for r in self.rows.values() if r['owner'] == vars(owner) and r.get('thread')
                and (origin.kind == 'desktop' or (r['origin']['kind'] == origin.kind
                and r['origin']['stamp'] == origin.stamp))]

    def intent(self, owner, origin, command, payload):
        key = 'inbox-' + digest(vars(owner), origin.kind, origin.stamp, command)
        fingerprint = digest(payload)
        if key in self.rows:
            row = self.rows[key]
            if row['fingerprint'] != fingerprint or (not row.get('confirmed') and row['client'] != self.client):
                raise Refused('conflicting_receipt')
            # Some operations (notably organize) have no upstream idempotency key.
            # Loss of the response is not permission to try the write again.
            if not row.get('confirmed'):
                raise Refused('outcome_unknown')
        else:
            row = dict(key=key, owner=vars(owner), origin=vars(origin), client=self.client, fingerprint=fingerprint)
        return row
