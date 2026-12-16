"""Trusted Mac enrollment and isolated, non-replayable turns (no live account)."""
import asyncio
from datetime import UTC, datetime
import json
from types import SimpleNamespace

import pytest
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

from tests.gateway.test_user_device_bridge import _DesktopDevice, _descriptor, _close
from tests.gateway import test_user_device_bridge as bridge_fixtures
from tests.waiting import async_wait_until
from tui_gateway.connection_capabilities import apply_client_capabilities

device_chat = bridge_fixtures.device_chat

PHONE = "+15550100123"
DM = "any;-;" + PHONE


def signed(key, challenge, device, *, profile="default", revision=1, enabled=True):
    sender, dm = (PHONE, DM) if enabled else ("", "")
    body = ["mac-v1", challenge, device["device_id"], device["connection_id"], profile, revision,
            enabled, sender, dm]
    public = key.public_key().public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)
    return dict(profile=profile, revision=revision, enabled=enabled, sender=sender, dm=dm,
                public_key=public.hex(), signature=key.sign(json.dumps(body, separators=(",", ":")).encode()).hex())


def pair(client, key, device, **kwargs):
    challenge = apply_client_capabilities(client, {})["mac_challenge"]
    record = signed(key, challenge, device, **kwargs)
    return apply_client_capabilities(client, {"device": device, "mac_pairings": [record]})["mac_profiles"]


@pytest.mark.asyncio
async def test_only_native_operator_can_pin_and_reconnect(device_chat, tmp_path):
    client = _DesktopDevice(asyncio.get_running_loop())
    chat = await device_chat(client)
    device = dict(_descriptor(tmp_path, chat.work), os="macos", connection_id="cloud")
    key = Ed25519PrivateKey.generate()
    try:
        assert not apply_client_capabilities(_DesktopDevice(client.loop), {}).get("mac_challenge")
        assert apply_client_capabilities(client, {}).get("mac_challenge")
        assert pair(client, key, device) == ["default"]
        assert pair(client, key, device, profile="elsewhere") == []
        assert pair(client, key, dict(device, connection_id="other")) == []
        assert pair(client, Ed25519PrivateKey.generate(), device) == []
        assert pair(client, key, device, enabled=False, revision=2) == []
        assert pair(client, key, device) == []  # signed, stale
    finally:
        await _close(chat)


@pytest.mark.asyncio
async def test_direct_route_concurrent_approval_and_offline_fencing(device_chat, tmp_path, monkeypatch):
    from gateway import paired_mac as mac, user_device_bridge as bridge
    from gateway.session_controls import AuthorityConnection
    from tests.gateway.test_user_device_bridge import _call, _turn
    client = _DesktopDevice(asyncio.get_running_loop())
    chat = await device_chat(client)
    a = chat.authority
    ref = SimpleNamespace(session_id=chat.session_id)
    key = Ed25519PrivateKey.generate()
    device = dict(_descriptor(tmp_path, chat.work), os='macos', connection_id='cloud')
    source = dict(platform='photon', user_id=PHONE, chat_id=DM, chat_type='dm')
    provenance = dict(platform='photon', transport_home=str(a.profile_id), runtime_home=str(a.profile_id))
    payload = dict(native_text_v1=dict(source=source, event=dict(message_id='msg'), provenance=provenance))
    raw = dict(platform='iMessage', messageId='msg', sender=dict(id=PHONE), space=dict(id=DM, type='dm'),
               directInbound=True, timestamp=datetime.now(UTC).isoformat(),
               content=dict(type='text'))
    from plugins.platforms.photon import auth
    from gateway.platforms import _shared
    record = dict(phone_number=PHONE, user_id='owner', dashboard_project_id='personal')
    monkeypatch.setattr(auth, '_load_auth', lambda: {'credential_pool': {'photon_user': [record]}})
    monkeypatch.setattr(auth, 'load_dashboard_project_id', lambda: 'personal')
    monkeypatch.setattr(_shared, 'get_scoped_secret', lambda name, *args, **kw: PHONE if name == 'PHOTON_ALLOWED_USERS' else None)
    try:
        assert pair(client, key, device) == ['default']
        for override in [dict(directInbound=False), dict(directInbound=None), dict(timestamp=None),
                         dict(timestamp='2000-01-01T00:00:00Z'), dict(timestamp='2099-01-01T00:00:00Z'),
                         dict(sender={}), dict(sender=dict(id='+15550000001')), dict(space=dict(type='group', id=DM)),
                         dict(space=dict(type='dm', id=PHONE)), dict(platform='other'), dict(messageId='other')]:
            mac.capture(a, 'bad', payload, raw={**raw, **override})
            assert 'bad' not in a.paired_mac.pending
        record['dashboard_project_id'] = 'different'
        mac.capture(a, 'bad', payload, raw=raw)
        assert 'bad' not in a.paired_mac.pending
        record['dashboard_project_id'] = 'personal'
        assert bridge.turn_device(_turn(chat)) is None  # cron/other admissions cannot borrow the attached chat
        denied = bridge.bind_turn(_turn(chat))
        try:
            result = await asyncio.to_thread(_call, chat, 'terminal', {'device': 'user', 'command': 'true'})
            assert 'not authorized' in result['error'] and not client.requests()
        finally:
            bridge.release_turn(denied)
        mac.capture(a, 'dm', payload, raw=raw)
        mac.capture(a, 'desk', {}, transport=client)
        with mac.admission_scope(a, ref, {'admission_id': 'dm'}):
            token = bridge.bind_turn(_turn(chat))
            try:
                dm = mac.for_turn(a, ref.session_id)
                with mac.admission_scope(a, ref, {'admission_id': 'desk'}):
                    desk = mac.for_turn(a, ref.session_id)
                    assert desk.grants is not dm.grants
                    first, second = await asyncio.gather(
                        asyncio.to_thread(_call, chat, 'terminal', {'device': 'user', 'command': 'printf paired'}),
                        asyncio.to_thread(desk.request, 'device.authorize', {'tool': 'terminal'}, timeout=5))
                    assert first['output'] == 'paired' and second['grant']
                    assert len({f['params']['session_id'] for f in client.requests('device.authorize')}) == 2
                    assert ':photon:' in client.requests('device.exec')[0]['params']['session_id']
                mac.disconnect(client)
                mac.capture(a, 'offline', payload, raw=raw)
                other = _DesktopDevice(client.loop)
                other.connection = AuthorityConnection(a, other, client.connection._identity, operator=True)
                assert pair(other, key, device) == ['default']
                assert not dm.connected()
                assert 'offline' in a.paired_mac.pending['offline'].unavailable
                assert not a.paired_mac.pending['offline'].connected()
                mac.capture(a, 'new', payload, raw=raw)
                fresh = a.paired_mac.pending['new']
                assert fresh.connected()
                # The new socket never subscribed to this conversation. A fresh request still
                # reaches it, and not the old socket. Outstanding cards expire on revocation.
                import threading
                other.hold_card = threading.Event()
                from tools.user_device.routes import DeviceRequestError
                approval = asyncio.create_task(asyncio.to_thread(
                    fresh.request, 'device.authorize', {'tool': 'terminal'}, timeout=5))
                await async_wait_until(other.requests, timeout=3, what='paired approval')
                pair(other, key, device, enabled=False, revision=2)
                with pytest.raises(DeviceRequestError):
                    await approval
                assert any(f.get('params', {}).get('type') == 'request.cancel' for f in other.frames)
                other.hold_card.set()
                assert await asyncio.to_thread(other.late_answered.wait, 2)
                assert not fresh.connected() and not other.requests('device.exec')
                await other.connection.close()
            finally:
                bridge.release_turn(token)
    finally:
        await _close(chat)
