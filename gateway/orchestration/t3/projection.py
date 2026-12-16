"""Read-only, bounded projections. A tool item in history is not a live request."""
import datetime as dt
from collections import Counter

from gateway.orchestration.t3.transport import Refused

ACTIVE = {'preparing', 'starting', 'running', 'waiting'}


def current(data):
    runs = sorted(data['runs'], key=lambda r: r['ordinal'])
    active = [r for r in runs if r['status'] in ACTIVE]
    if (len(active) > 1 or not runs or len({r['id'] for r in runs}) != len(runs)
            or len({r['ordinal'] for r in runs}) != len(runs)
            or any(r['threadId'] != data['thread']['id'] for r in runs)):
        raise Refused('ambiguous_run')
    if active:
        return active[0]
    queued = [r for r in runs if r['status'] == 'queued']
    if queued and all(r.get('queueHeld') for r in queued):
        return min(queued, key=lambda r: (r.get('queuePosition') or r['ordinal'], r['ordinal']))
    return runs[-1]


def _root_workspace(data, run):
    thread = data['thread']
    roots = [s for s in data.get('checkpointScopes', ()) if s['kind'] == 'root_run'
             and s['threadId'] == thread['id'] and s['runId'] == run['id']]
    return (len(roots) == 1 and roots[0]['nodeId'] == run['rootNodeId']
            and roots[0]['providerThreadId'] == run['providerThreadId'] and roots[0]['cwd'] == thread['worktreePath'])


def _session_matches(data, run, identity, remembered):
    sessions = data['providerSessions']
    # T3 drops process records on restart. A prior, fully verified binding can
    # resume a finished native thread, never authorize a live request or steer.
    if not sessions:
        return (identity == remembered and run['status'] in ('completed', 'interrupted', 'failed', 'cancelled')
                and _root_workspace(data, run))
    session = _unique(sessions, 'id').get(identity[1])
    if (not session or session['driver'] != identity[2] or session['providerInstanceId'] != run['providerInstanceId']
            or session['model'] != run['modelSelection']['model']):
        return False
    # A shared Codex app-server keeps the first thread's process cwd. Only
    # T3's per-run root checkpoint can attest a different execution cwd.
    return (session['cwd'] == data['thread']['worktreePath']
            or (session['driver'] == 'codex' and _root_workspace(data, run)))


def native(data, run, remembered=None):
    thread = data['thread']
    provider = _unique(data['providerThreads'], 'id').get(run['providerThreadId'])
    if not provider or not provider['providerSessionId'] or thread['activeProviderThreadId'] != provider['id']:
        return None
    ref = provider['nativeThreadRef']
    if (provider['appThreadId'] != thread['id'] or provider['providerInstanceId'] != run['providerInstanceId']
            or not ref or not ref['nativeId'] or ref['strength'] != 'strong' or ref['driver'] != provider['driver']):
        return None
    identity = [provider['id'], provider['providerSessionId'], ref['driver'], ref['nativeId']]
    return identity if _session_matches(data, run, identity, remembered) else None


def held_identity(data, link):
    # Starting a queued run releases the whole queue in T3. Never release
    # unknown entries or resume a different native conversation.
    issued = link.get('followups', {})
    executed = []
    for run in data['runs']:
        if run['status'] != 'queued':
            executed.append(run)
        elif (not run.get('queueHeld') or run['id'] not in issued or run['modelSelection'] != link['selection']
              or run['providerInstanceId'] != link['selection']['instanceId']):
            return None
    if not executed or not link.get('native'):
        return None
    return native(data, max(executed, key=lambda r: r['ordinal']), link['native'])


def _approval(item, request):
    # Never turn session/always grants into an apparent one-shot choice, or
    # offer consent to push hooks without a review of the underlying commands.
    if (item.get('requestKind') != request['kind'] or item.get('fullAccessOverride') or item.get('pushHooks')
            or not item.get('prompt') or not item['prompt'].strip()):
        return None
    details = [item.get('appName'), item['prompt'], item.get('reason')]
    if 'options' in item:
        options = _unique(item['options'], 'decision')
        if not {'accept', 'decline'} <= options.keys():
            return None
        for key in ('accept', 'decline'):
            details.extend((options[key]['label'], options[key].get('warning')))
    prompt = '\n'.join(part for part in details if part)
    if len(prompt) > 16000:
        return None
    return dict(id=request['id'], kind='approval', prompt=prompt, questions=[])


def _prompt(item, request):
    if item['type'] == 'approval_request' and request['kind'] in ('command', 'file-change', 'file-read', 'permission'):
        return _approval(item, request)
    if item['type'] != 'user_input_request' or request['kind'] != 'user_input' or item.get('responseMode'):
        return None
    questions = []
    for q in item['questions']:
        options = [o.get('value', o['label']) for o in q['options']]
        custom = q.get('allowCustomAnswer', not options)
        if q.get('multiSelect') or (not custom and not options) or q['id'] in ('__proto__', 'constructor', 'prototype'):
            return None
        questions.append(dict(id=q['id'], text=q['question'], options=options, custom=custom))
    if questions and len({q['id'] for q in questions}) == len(questions):
        return dict(id=request['id'], kind='question', prompt='', questions=questions)
    return None


def _unique(rows, key):
    counts = Counter(r[key] for r in rows)
    return {r[key]: r for r in rows if counts[r[key]] == 1}


def _active_turns(data, run, identity):
    if not run.get('activeAttemptId'):
        return set()
    # Changing a thread's mode does not change an already started turn.
    # Recovery can also reuse the provider thread for a new native session.
    attempt = _unique(data['attempts'], 'id').get(run['activeAttemptId'])
    if (not attempt or attempt['runId'] != run['id'] or attempt['rootNodeId'] != run['rootNodeId']
            or attempt['status'] != 'running' or attempt['completedAt']
            or attempt.get('startedModes', {}).get('runtimeMode') != 'approval-required'
            or attempt['providerInstanceId'] != run['providerInstanceId'] or attempt['providerThreadId'] != identity[0]
            or attempt.get('nativeThreadId', identity[3]) != identity[3]):
        return set()
    return {k for k, t in _unique(data['providerTurns'], 'id').items() if t['providerThreadId'] == identity[0]
            and t['nodeId'] == run['rootNodeId'] and not t['completedAt'] and t['status'] == 'running'
            and t.get('runAttemptId') == attempt['id'] and attempt['providerTurnId'] in (None, k)}


def steerable(data, run, identity):
    if not identity or run['status'] != 'running' or not run.get('activeAttemptId'):
        return False
    session = _unique(data['providerSessions'], 'id').get(identity[1])
    return (session is not None and session['status'] in ('ready', 'running')
            and session['capabilities']['turns']['supportsActiveSteering'] is True
            and len(_active_turns(data, run, identity)) == 1)


def _live_nodes(data, run, identity):
    # The provider turn is on the root node, the prompt is a distinct child.
    nodes = _unique(data['nodes'], 'id')
    local = {k: n for k, n in nodes.items() if n['runId'] == run['id'] and n['threadId'] == data['thread']['id']
             and n['providerThreadId'] == identity[0]}
    if run['rootNodeId'] not in local:
        return set()
    turns = _active_turns(data, run, identity)
    return {(n['id'], n['providerTurnId'], n['runtimeRequestId']) for n in local.values()
            if n.get('providerTurnId') in turns and n['rootNodeId'] == run['rootNodeId'] and n['status'] == 'waiting'}


def _pending(data, run, identity):
    if not identity or run['status'] not in ACTIVE:
        return []
    live = _live_nodes(data, run, identity)
    counts = Counter(r['id'] for r in data['runtimeRequests'])
    candidates = [i for i in data['turnItems'] if i.get('requestId')]
    items = _unique(candidates, 'requestId')
    result = []
    for r in data['runtimeRequests']:
        capability = r['responseCapability']
        item = items.get(r['id'])
        if (not item or counts[r['id']] != 1 or r['status'] != 'pending' or item['nodeId'] != r['nodeId']
                or item['runId'] != run['id'] or item['threadId'] != data['thread']['id'] or item['providerThreadId'] != identity[0]
                or (r['nodeId'], r['providerTurnId'], r['id']) not in live
                or item['providerTurnId'] != r['providerTurnId'] or capability['type'] != 'live'
                or capability['providerSessionId'] != identity[1]):
            continue
        if prompt := _prompt(item, r):
            result.append(prompt)
    return result


def _items(data):
    thread = data['thread']['id']
    messages = {(m['id'], m['runId']): m['text'] for m in data['messages'] if m['threadId'] == thread
                and m.get('role') != 'system' and not m.get('workflowScript')}
    rows = []
    for item in data['turnItems'][-300:]:
        kind = item['type']
        if item['threadId'] != thread or item.get('workflowScript'):
            continue
        if kind in ('user_message', 'assistant_message'):
            text = item.get('text') or messages.get((item.get('messageId'), item['runId']))
        elif kind == 'file_change':
            text = item['fileName']
        elif kind in ('command_execution', 'file_search', 'web_search', 'dynamic_tool', 'checkpoint', 'subagent'):
            text = kind.replace('_', ' ')
        else:
            continue
        if not isinstance(text, str) or not text:
            continue
        rows.append(dict(id=item['id'], run_id=item.get('runId'), kind=kind, text=text[:24000], status=item['status']))
    return rows


def card(data, run, identity, *, detail=False):
    thread = data['thread']
    pending = _pending(data, run, identity) if thread['worktreePath'] else []
    state = run['status']
    if state == 'queued' and run.get('queueHeld'):
        state = 'held'
    if state == 'cancelled':
        state = 'interrupted'
    if state in ACTIVE and any(r['status'] == 'pending' for r in data['runtimeRequests']):
        state = 'blocked' if pending else 'review'
    if state == 'waiting':
        state = 'review'
    until = thread['snoozedUntil']
    if until and dt.datetime.fromisoformat(until) <= dt.datetime.now(dt.UTC):
        until = None
    continuable = bool(identity and thread['worktreePath']) and state in ('running', 'completed', 'interrupted', 'failed')
    model = run['modelSelection']
    return dict(thread_id=thread['id'], title=thread['title'], run_id=run['id'], state=state,
                run_status=run['status'],
                has_pending_approval=any(r['kind'] == 'approval' for r in pending),
                has_pending_input=any(r['kind'] == 'question' for r in pending),
                continuable=continuable, steerable=continuable and steerable(data, run, identity),
                project=thread['projectId'], workspace=thread['worktreePath'] or '',
                provider=model['instanceId'], model=model['model'], effort=next((o['value'] for o in model['options']
                if o['id'] in ('thought_level', 'reasoningEffort', 'effort', 'thinkingLevel', 'variant')), ''),
                updated=thread['updatedAt'], created=thread['createdAt'], settled=bool(thread['settledAt']),
                snoozed=until or '', parent=thread['lineage']['parentThreadId'] or '',
                resumable=(state == 'interrupted' and continuable) or (state == 'held' and bool(identity)),
                queued=sum(r['status'] == 'queued' for r in data['runs']),
                items=_items(data) if detail else [], requests=pending if detail else [])
