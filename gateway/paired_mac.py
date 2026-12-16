"""A profile's trusted Mac. Only an interactive native ticket can enroll a key.

The profile home pins the first key, principal, device and saved connection.
Each socket proves possession independently. No socket, request, grant or
admission permission survives a restart. Never select a different pairing.
"""
from __future__ import annotations

from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime
import hashlib
import json
import logging
from pathlib import Path
import re
import secrets
import threading
import time
import weakref

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import load_der_public_key
from pydantic import ValidationError

from gateway.session_authorities import served_profile_name, serving_authorities
from tui_gateway.contracts.liveness import MacPairing
from utils import atomic_json_write
from tools.user_device.routes import DeviceRequestError, GrantBook, forget_route


logger = logging.getLogger(__name__)
_LOCK = threading.RLock()


def challenge_native_operator(connection):
    identity = connection._identity
    transport = connection.transport
    if (connection.native_owner and not identity.get('relayed_login') and identity.get('provider') == 'local'
            and {'session:operator', 'session:submit', 'session:respond'} <= connection.actor.capabilities
            and not getattr(transport, 'mac_challenge', None)):
        transport.mac_challenge = secrets.token_hex(32)
        transport.mac_owner = connection


def _digest(*parts):
    return hashlib.sha256(json.dumps(parts, separators=(',', ':')).encode()).hexdigest()


def _verify(entry, device, challenge):
    if entry.enabled:
        if not re.fullmatch(r'\+[1-9][0-9]{6,14}', entry.sender) or entry.dm not in (
                entry.sender, 'any;-;' + entry.sender):
            return False
        if entry.profile in device.get('off_profiles', ()):
            return False
    elif entry.sender or entry.dm:
        return False
    body = ['mac-v1', challenge, device['device_id'], device['connection_id'], entry.profile,
            entry.revision, entry.enabled, entry.sender, entry.dm]
    key = load_der_public_key(bytes.fromhex(entry.public_key))
    if not isinstance(key, Ed25519PublicKey):
        return False
    key.verify(bytes.fromhex(entry.signature), json.dumps(body, ensure_ascii=False, separators=(',', ':')).encode())
    return True


def _authorities(connection):
    if connection.host_scoped:
        return serving_authorities(connection.authority.runner)
    return [connection.authority]


def acknowledge(transport, params, device):
    challenge = getattr(transport, 'mac_challenge', None)
    if not challenge:
        return {}
    accepted = []
    answer = {'mac_challenge': challenge, 'mac_profiles': accepted}
    if 'device' not in params:
        return answer
    if not device or device.get('os') != 'macos' or device.get('connection_id') in ('', 'local', None):
        disconnect(transport)
        return answer
    entries = params.get('mac_pairings')
    if not isinstance(entries, list) or not 0 < len(entries) <= 64:
        disconnect(transport)
        return answer
    owner = transport.mac_owner
    for raw in entries:
        try:
            entry = MacPairing.model_validate(raw)
            if not _verify(entry, device, challenge):
                continue
            matches = [a for a in _authorities(owner) if served_profile_name(a.profile_id) == entry.profile]
            if len(matches) == 1 and register(matches[0], owner, device, entry):
                accepted.append(entry.profile)
        except (InvalidSignature, OSError, ValidationError, ValueError, TypeError, KeyError):
            # Malformed proof or unreadable pin: no registration, never replace the pin.
            continue
    disconnect(transport, keep=accepted)
    return answer


class Registration:
    def __init__(self, authority):
        self.authority = authority
        self.path = Path(authority.profile_id) / 'paired-mac.json'
        self.sockets = {}
        self.routes = weakref.WeakSet()
        self.pending = {}
        self.inbox_inputs = {}
        try:
            self.pin = json.loads(self.path.read_text(encoding='utf-8-sig'))
            if not isinstance(self.pin, dict) or not self.pin.get('owner'):
                raise ValueError('Invalid Mac registration')
        except FileNotFoundError:
            self.pin = None

    def update(self, owner, device, entry):
        identity = _digest(owner.actor.subject, self.authority.profile_id, device['connection_id'],
                           device['device_id'], entry.public_key)
        pin = {'owner': identity, 'revision': entry.revision, 'enabled': entry.enabled,
               'personal': _digest(entry.sender, entry.dm), 'device': device if entry.enabled else None}
        if self.pin:
            if self.pin['owner'] != identity or self.pin['revision'] > entry.revision:
                return False
            if self.pin['revision'] == entry.revision and self.pin['personal'] != pin['personal']:
                return False
        elif not entry.enabled:
            return False
        if pin != self.pin:
            if not self.pin or self.pin['revision'] != entry.revision:
                self.invalidate()
            atomic_json_write(self.path, pin, mode=0o600)
            self.pin = pin
        if entry.enabled:
            self.sockets[owner.transport.mac_challenge] = owner.transport
        return entry.enabled

    def invalidate(self):
        self.sockets.clear()
        self.inbox_inputs.clear()
        for route in list(self.routes):
            route.revoke()
        self.routes.clear()


def registration(authority):
    with _LOCK:
        if not hasattr(authority, 'paired_mac'):
            authority.paired_mac = Registration(authority)
        return authority.paired_mac


def register(authority, owner, device, entry):
    with _LOCK:
        if getattr(authority, 'retired', False) or owner.transport.closed:
            return False
        return registration(authority).update(owner, device, entry)


def disconnect(transport, *, keep=()):
    owner = getattr(transport, 'mac_owner', None)
    if owner is None:
        return
    with _LOCK:
        for authority in _authorities(owner):
            if served_profile_name(authority.profile_id) in keep:
                continue
            reg = getattr(authority, 'paired_mac', None)
            if reg and reg.sockets.pop(transport.mac_challenge, None) is transport:
                for route in list(reg.routes):
                    if route.transport is transport:
                        route.revoke()


class MacRoute:
    """One newly admitted turn. Its transport never moves, including from offline to online."""
    names_owner = True
    withdrawn = False

    def __init__(self, reg, transport, source):
        self.reg = reg
        self.transport = transport
        self.descriptor = dict(reg.pin['device'], paired_mac=True)
        self.grants = GrantBook()
        self.created = time.monotonic()
        self.revoked = False
        self.scope = secrets.token_hex(32)
        self.session_id = f"paired:{reg.pin['revision']}:{getattr(transport, 'mac_challenge', '')}:{source}:{self.scope}"
        reg.routes.add(self)

    def revoke(self):
        self.revoked = True
        self.grants.drop()
        forget_route(self)

    def connected(self):
        t = self.transport
        return bool(not self.revoked and t and not t.closed and not getattr(self.reg.authority, 'retired', False)
                    and self.reg.sockets.get(t.mac_challenge) is t and t.user_device == self.reg.pin['device'])

    def accepts(self, transport, session_id):
        return self.transport is transport and self.session_id == session_id and self.connected()

    def publish(self, session_id, payload, *, event_type):
        """Clear a timed-out card only on its original socket, never in a session replay ring."""
        if event_type == 'request.cancel' and self.session_id == session_id and not self.transport.closed:
            self.transport.write({'jsonrpc': '2.0', 'method': 'event', 'params': {
                'type': event_type, 'session_id': session_id, 'payload': payload}})

    @property
    def unavailable(self):
        reason = 'not authorized' if self.revoked else 'offline'
        return (f'The paired Mac is {reason} for this request. Identify the blocked Mac steps and continue '
                'independent Orgo work. Never substitute hosts or retry without a fresh request.')

    def request(self, method, params, *, timeout, cancelled=lambda: False):
        from gateway.session_server_requests import ask_transport
        if not self.connected() or cancelled():
            raise DeviceRequestError(0, self.unavailable)
        owned = {**params, 'profile': served_profile_name(self.reg.authority.profile_id)}
        result, error = ask_transport(self, self.session_id, method, owned, target=self.transport,
                                      cancelled=lambda: cancelled() or not self.connected(), timeout=timeout)
        if not self.connected():
            raise DeviceRequestError(0, self.unavailable)
        if error or result is None:
            raise DeviceRequestError((error or {}).get('code', 0), (error or {}).get('message', 'Mac request expired'))
        return result


def _personal_owner(sender, line=None):
    from plugins.platforms.photon.auth import registered_operator
    from gateway.platforms._shared import get_scoped_secret
    allowed = get_scoped_secret('PHOTON_ALLOWED_USERS') or ''
    return sender in re.split(r'[,\s]+', allowed) and registered_operator(sender, line)


def _personal(authority, pin, payload, raw):
    native = payload.get('native_text_v1') or {}
    provenance = native.get('provenance') or {}
    source = native.get('source') or {}
    if not isinstance(raw, dict) or 'relay' in provenance or provenance.get('platform') != 'photon':
        return False
    # Never treat a sidecar's display fallback or a catch-up delivery as new authority.
    if raw.get('directInbound') is not True or source.get('is_bot') or native.get('ingress_sha256'):
        return False
    try:
        sent = datetime.fromisoformat(raw['timestamp'])
        if sent.tzinfo is None or not -15 <= time.time() - sent.timestamp() <= 120:
            return False
    except (AttributeError, KeyError, TypeError, ValueError, OverflowError, OSError):
        return False
    sender, dm = source.get('user_id'), source.get('chat_id')
    space = raw.get('space') or {}
    return (source.get('platform') == 'photon' and source.get('chat_type') == 'dm'
            and not source.get('thread_id') and _digest(sender, dm) == pin['personal']
            and provenance.get('transport_home') == str(authority.profile_id) == provenance.get('runtime_home')
            and str(raw.get('platform')).lower() == 'imessage' and raw.get('messageId')
            and raw['messageId'] == native['event']['message_id']
            and space.get('id') == dm and space.get('type') == 'dm'
            and (raw.get('sender') or {}).get('id') == sender
            and (raw.get('content') or {}).get('type') in ('text', 'reply', 'voice', 'attachment')
            and _personal_owner(sender, space.get('phone')))


def capture(authority, admission_id, payload, *, transport=None, raw=None):
    """Only on a NEW commit, never on retry/recovery. No permissions in the durable envelope."""
    try:
        reg = registration(authority)
        pin = reg.pin
        if not pin or not pin['enabled']:
            return
        photon = transport is None
        if photon:
            from gateway.session_authorities import owner_scope
            with owner_scope(authority):
                if not _personal(authority, pin, payload, raw):
                    return
        with _LOCK:
            if pin is not reg.pin:
                return
            if photon:
                if str(payload.get('text', '')).casefold().startswith('inbox '):
                    if len(reg.inbox_inputs) >= 128:
                        reg.inbox_inputs.pop(next(iter(reg.inbox_inputs)))
                    reg.inbox_inputs[admission_id] = (pin, raw)
                    return
                transport = next((t for t in reversed(reg.sockets.values()) if not t.closed), None)
            elif reg.sockets.get(getattr(transport, 'mac_challenge', None)) is not transport:
                return
            if len(reg.pending) >= 512:
                reg.pending.pop(next(iter(reg.pending))).revoke()
            reg.pending[admission_id] = MacRoute(reg, transport, 'photon' if photon else 'desktop')
    except Exception:  # A broken registration must not break the already committed Orgo turn.
        logger.exception('Could not bind Mac route; continuing without device access')


_admission: ContextVar[tuple | None] = ContextVar('mac_admission', default=None)


@contextmanager
def admission_scope(authority, ref, row):
    reg = getattr(authority, 'paired_mac', None)
    with _LOCK:
        route = reg.pending.pop(row['admission_id'], None) if reg else None
    if route and time.monotonic() - route.created > 120:
        route.revoke()
    token = _admission.set((authority, ref.session_id, route))
    try:
        yield
    finally:
        _admission.reset(token)
        if route:
            route.revoke()


class Denied:
    """No tool or prompt exposure; an explicit attempted call gets a precise refusal."""
    unauthorized = True
    descriptor = None


DENIED = Denied()


def for_turn(authority, session_id):
    binding = _admission.get()
    if binding and binding[0] is authority and binding[1] == session_id and binding[2]:
        return binding[2]
    try:
        return DENIED if registration(authority).pin else None
    except (OSError, ValueError):
        return DENIED
