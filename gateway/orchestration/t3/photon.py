"""Explicit personal iMessage commands. No forwarded grants and no approvals over messaging."""
import asyncio
import json
import re

from gateway import owner_identity, paired_mac
from gateway.orchestration.bridge import canonical
from gateway.orchestration.t3.links import Links, Origin, Owner, digest
from gateway.orchestration.t3.portal import operate
from gateway.orchestration.t3.transport import Settings
from gateway.session_envelope import restore_native_source
from gateway.session_persistence import authority_persistence
from persistence.core.errors import AuthorityRefusal


def _principal(source):
    return 'messaging:' + json.dumps([source.profile, 'photon', source.chat_id, source.thread_id,
                                       source.user_id], separators=(',', ':'))


def _stamp(pin, line):
    return digest(pin['owner'], pin['revision'], pin['personal'], line)


def reference(thread, run, stamp):
    return digest(thread, run, stamp)[:12]


def _parent(auth, subject):
    row = authority_persistence(auth).sessions.get_by_title('Bot Chat')
    sid = auth.logical_owner(row.session_id) if row and row.hidden else None
    if not sid or not canonical(auth, sid, subject, operator=True):
        raise AuthorityRefusal('permission_denied')
    return sid


def _authorized(auth, source, principal):
    return (source.platform.value == 'photon' and source.chat_type == 'dm' and not source.thread_id
            and not source.is_bot and not source.delivered_via_upstream_relay and principal == _principal(source)
            and auth.runner._is_user_authorized_for_source(source, allow_adapter_delegation=False))


def _reply(auth, parent, subject, origin, target_id, text):
    # Only the ID of an acknowledged outgoing notice is authority. Never parse
    # its quoted display text, or infer a thread from the most recent message.
    match = re.fullmatch(r'Inbox (steer|queue|stop)(?::\s*(.+))?', text, re.IGNORECASE | re.DOTALL)
    if not match or not target_id:
        raise AuthorityRefusal('invalid_params')
    root = authority_persistence(auth).scope.profile_dir
    settings = Settings.load(root)
    owner = Owner(str(auth.profile_id), parent, subject, settings.environment)
    links = Links(root, settings).owned(owner, origin)
    candidates = [r for r in links if not r.get('parent') and r.get('reply') == digest(
        origin.stamp, r['thread'], r['run'], target_id)]
    if len(candidates) != 1:
        raise AuthorityRefusal('stale_generation')
    link = candidates[0]
    return dict(action=match[1].lower(), thread_id=link['thread'], run_id=link['run'],
                task=match[2] or '', environment=settings.environment)


async def _dispatch(auth, row, event, pin, raw):
    subject = owner_identity.host_owner_subject()
    parent = _parent(auth, subject)
    line = raw['space']['phone']
    origin = Origin('photon', row['admission_id'], _stamp(pin, line), line)
    content = raw['content']
    reply = content['type'] == 'reply'
    if reply:
        if not event.reply_to_is_own_message or content.get('targetMessageId') != event.reply_to_message_id:
            raise AuthorityRefusal('permission_denied')
        content = content['content']

    def check():
        auth._require_admission_open()
        if (not line or pin is not paired_mac.registration(auth).pin or not pin['enabled']
                or auth.executing.get(row['target_session_id']) != row['generation']
                or not paired_mac._personal(auth, pin, row['payload'], raw)
                or content['type'] != 'text' or content['text'] != row['payload']['text']
                or event.text != row['payload']['text'] or row['request_id'] != raw['messageId']
                or not _authorized(auth, event.source, row['principal_id']) or _parent(auth, subject) != parent):
            raise AuthorityRefusal('permission_denied')

    check()
    text = event.text.strip()
    match = re.fullmatch(r'Inbox start ([^:\n]{1,90}):\s*(.+)', text, re.IGNORECASE | re.DOTALL)
    if reply:
        params = _reply(auth, parent, subject, origin, event.reply_to_message_id, text)
    elif match:
        params = dict(action='start', title=match[1], task=match[2])
    else:
        result = await operate(auth, parent, subject, origin, dict(action='list'), check)
        rows = {reference(t['thread_id'], t['run_id'], origin.stamp): t for t in result['threads']}
        if len(rows) != len(result['threads']):
            raise AuthorityRefusal('ambiguous_thread')
        if text.casefold() == 'inbox status':
            return '\n'.join(f"{key} {t['title'][:80]} · {t['state']}" for key, t in list(rows.items())[:8]) or 'No linked tasks.'
        match = re.fullmatch(r'Inbox (steer|queue|stop) ([a-f0-9]{12})(?::\s*(.+))?', text, re.IGNORECASE | re.DOTALL)
        if not match or match[2] not in rows:
            return 'Use Inbox status for an exact current reference. Approvals stay in Desktop.'
        target = rows[match[2]]
        params = dict(action=match[1].lower(), thread_id=target['thread_id'], run_id=target['run_id'],
                      task=match[3] or '', environment=result['environment'])
    await operate(auth, parent, subject, origin, dict(params, command_id=row['admission_id']), check)
    return 'Accepted by T3. Check Inbox status for progress.'


async def inbox_command(auth, row, event):
    if (getattr(event.source.platform, 'value', None) != 'photon' or event.internal
            or not isinstance(event.text, str) or not event.text.casefold().startswith('inbox ')):
        return None
    try:
        reg = paired_mac.registration(auth)
        with paired_mac._LOCK:
            proof = reg.inbox_inputs.pop(row['admission_id'], None)
        if proof:
            return await _dispatch(auth, row, event, *proof)
    except (ValueError, KeyError, TypeError, OSError, RuntimeError):
        return 'Inbox request not confirmed. Check Desktop.'
    return 'Inbox request not confirmed. Check Desktop.'


async def deliver(auth, book, link, view, notice):
    pin = paired_mac.registration(auth).pin
    owner, origin = link['owner'], link['origin']
    line = origin['line']
    if (not pin or not pin['enabled'] or owner['subject'] != owner_identity.host_owner_subject()
            or _stamp(pin, line) != origin['stamp'] or _parent(auth, owner['subject']) != owner['parent']):
        return False
    row = authority_persistence(auth).admissions.get(admission_id=origin['admission'])
    if not row:
        return False
    source = restore_native_source(row.payload, auth.runner)
    if (not _authorized(auth, source, row.principal_id) or not paired_mac._personal_owner(source.user_id, line)
            or paired_mac._digest(source.user_id, source.chat_id) != pin['personal']):
        return False
    adapter = auth.runner._adapter_for_source(source)
    key = reference(link['thread'], link['run'], origin['stamp'])
    # Photon has no exactly-once primitive. Never silently resend an unknown outcome.
    link['attempted'] = notice
    book.save()
    result = await asyncio.wait_for(adapter.send(source.chat_id, f"Inbox {key} · {view['state']}. Open in Desktop."), 5)
    if result.success is not True or not result.message_id:
        return False
    link['reply'] = digest(origin['stamp'], link['thread'], link['run'], result.message_id)
    return True
