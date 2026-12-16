"""Only live, supervised subscription choices can be offered to Inbox."""
import datetime as dt

import pytest


def test_neon_requires_the_official_personal_route_and_both_quota_windows():
    from gateway.orchestration.t3.providers import choices

    model = dict(id='gemini-4-neon', options=[dict(id='thought_level', values=['high', 'xhigh'])])
    offer = dict(providerInstanceId='antigravity', driverKind='antigravity', models=[model], constraints=[])
    auth = dict(type='oauth-personal', status='authenticated', email='test@example.invalid')
    limits: dict = dict(checkedAt=dt.datetime.now(dt.UTC).isoformat(),
                  windows=[dict(id=k, usedPercent=10) for k in ('gemini-5h', 'gemini-weekly')])
    driver = dict(instanceId='antigravity', driver='antigravity', status='ready', auth=auth,
                  installed=True, enabled=True, usageLimits=limits)
    options = choices([offer], [driver])
    assert [(o.provider, o.model, o.effort) for o in options] == [
        ('antigravity', 'gemini-4-neon', 'high'), ('antigravity', 'gemini-4-neon', 'xhigh')]
    for bad in [dict(auth=dict(auth, type='api-key')), dict(driver='pi'), dict(enabled=False),
                dict(usageLimits={}), dict(status='warning'), dict(auth=dict(auth, status='unknown'))]:
        assert not choices([offer], [{**driver, **bad}])
    limits['windows'][0]['usedPercent'] = 100
    assert not choices([offer], [driver])
    limits['windows'][0]['usedPercent'] = 0
    assert not choices([offer], [dict(driver, supportedRuntimeModes=['full-access'])])
    assert not choices([dict(offer, models=[dict(model, options=[])])], [driver])
    limits['windows'].append(dict(id='gemini-5h', usedPercent=100))
    assert not choices([offer], [driver])


def test_transcript_is_local_public_and_never_forwards_raw_tool_or_hidden_data():
    from gateway.orchestration.t3.projection import _items

    def item(kind, thread='owned', **extra):
        return dict(id=kind, threadId=thread, runId='r', type=kind, status='completed', **extra)

    items = [item('assistant_message', text='Visible'), item('user_message', text='', messageId='msg', textOmitted=True),
             item('command_execution', input='private', output='private'), item('reasoning', text='private'),
             item('secret_request', text='private'), item('dynamic_tool', title='private'),
             item('unknown', text='private'), item('assistant_message', thread='other', text='private')]
    rows = _items(dict(thread=dict(id='owned'), turnItems=items,
                       messages=[dict(id='msg', threadId='owned', runId='r', text='My question')]))
    assert [r['text'] for r in rows[:2]] == ['Visible', 'My question']
    assert rows[2]['kind'] == 'command_execution'
    assert 'private' not in str(rows)


def test_runtime_request_must_match_one_live_provider_turn_and_action():
    from gateway.orchestration.t3.projection import _pending

    request = dict(id='req', status='pending', kind='command', nodeId='n', providerTurnId='turn',
                   responseCapability=dict(type='live', providerSessionId='s'))
    item = dict(id='i', requestId='req', requestKind='command', prompt='write output', type='approval_request',
                threadId='t', nodeId='n', providerThreadId='pt', providerTurnId='turn', runId='run')
    root = dict(id='root', runId='run', threadId='t', providerThreadId='pt')
    node = dict(root, id='n', rootNodeId='root', providerTurnId='turn', runtimeRequestId='req', status='waiting')
    data: dict = dict(thread=dict(id='t'), nodes=[root, node], runtimeRequests=[request],
                providerTurns=[dict(id='turn', providerThreadId='pt', nodeId='root', runAttemptId='a',
                                    completedAt=None, status='running')],
                turnItems=[item])
    run = dict(id='run', status='waiting', rootNodeId='root', activeAttemptId='a', providerInstanceId='p')
    attempt = dict(id='a', runId='run', providerThreadId='pt', rootNodeId='root', nativeThreadId='native',
                   providerTurnId='turn', providerInstanceId='p', status='running', completedAt=None,
                   startedModes=dict(runtimeMode='approval-required'))
    data['attempts'] = [attempt]
    identity = ['pt', 's', 'codex', 'native']
    assert _pending(data, run, identity)[0]['id'] == 'req'
    for change in (dict(nativeThreadId='other'), dict(providerTurnId='stale'), dict(providerInstanceId='other'),
                   dict(runId='other'), dict(status='superseded'), dict(startedModes=dict(runtimeMode='full-access'))):
        assert not _pending(dict(data, attempts=[dict(attempt, **change)]), run, identity)
    assert not _pending(dict(data, attempts=[]), run, identity)
    assert not _pending(dict(data, attempts=[attempt, attempt]), run, identity)
    for change in (dict(threadId='other'), dict(providerThreadId='elsewhere'), dict(nodeId='old'),
                   dict(requestKind='permission'), dict(fullAccessOverride={'enabled': True})):
        assert not _pending(dict(data, turnItems=[dict(item, **change)]), run, identity)
    assert not _pending(dict(data, runtimeRequests=[request, request]), run, identity)
    assert not _pending(dict(data, nodes=[root, dict(node, providerTurnId='old')]), run, identity)
    assert not _pending(dict(data, providerTurns=data['providerTurns'] * 2), run, identity)
    assert not _pending(dict(data, providerTurns=[dict(data['providerTurns'][0], runAttemptId=None)]),
                        dict(run, activeAttemptId=None), identity)


def test_uncertain_write_cannot_be_replayed_after_reconnect(tmp_path):
    from gateway.orchestration.t3.links import Links, Origin, Owner
    from gateway.orchestration.t3.transport import Refused, Settings

    settings = Settings(1, 'env', 'fixture', 'fixture')
    args = Owner('home', 'parent', 'owner', 'env'), Origin('desktop'), 'send', {'action': 'queue'}
    book = Links(tmp_path, settings)
    intent = book.intent(*args)
    book.rows[intent['key']] = intent
    book.save()
    with pytest.raises(Refused, match='outcome_unknown'):
        Links(tmp_path, settings).intent(*args)


@pytest.mark.platforms('posix')
def test_owner_receipts_cannot_be_shared_or_redirected(tmp_path):
    from gateway.orchestration.t3.links import Links
    from gateway.orchestration.t3.transport import Refused, Settings

    settings = Settings(1, 'env', 'fixture', 'fixture')
    book = Links(tmp_path, settings)
    book.save()
    path = tmp_path / 't3-links.json'
    path.chmod(0o640)
    with pytest.raises(Refused, match='unsafe_configuration'):
        Links(tmp_path, settings)
    path.chmod(0o600)
    stage = tmp_path / 't3-links.json.tmp'
    stage.write_text('pending')
    with pytest.raises(Refused, match='outcome_unknown'):
        book.save()
    assert stage.read_text() == 'pending'
    stage.unlink()
    alias = tmp_path / 'other'
    alias.hardlink_to(path)
    with pytest.raises(Refused, match='unsafe_configuration'):
        Links(tmp_path, settings)
    path.unlink()
    path.symlink_to(alias)
    with pytest.raises(Refused, match='unsafe_configuration'):
        Links(tmp_path, settings)
    book.rows['test'] = {'unrelated': True}
    with pytest.raises(Refused, match='unsafe_configuration'):
        book.save()
    assert 'unrelated' not in alias.read_text()
    (tmp_path / 't3-inbox.json').symlink_to(alias)
    with pytest.raises(Refused, match='unsafe_configuration'):
        Settings.load(tmp_path)


def test_never_substitute_an_approval_for_an_unavailable_or_ambiguous_decision():
    from gateway.orchestration.t3.projection import _prompt

    item = dict(type='approval_request', prompt='Write notes', requestKind='command')
    request = dict(id='id', kind='command')
    once = dict(decision='accept', label='Once')
    deny = dict(decision='decline', label='Deny')
    assert _prompt(dict(item, options=[once, deny]), request)
    for options in ([], [deny], [once, once, deny], [dict(once, decision='acceptForSession'), deny]):
        assert not _prompt(dict(item, options=options), request)
    warning = dict(once, warning='Access outside the workspace')
    preview = _prompt(dict(item, options=[warning, deny], reason='Needs read access'), request)
    assert 'Access outside the workspace' in preview['prompt'] and 'Needs read access' in preview['prompt']
    assert not _prompt(dict(item, pushHooks={'branch': 'unreviewed'}), request)


def test_steering_requires_live_attempt_and_positive_native_capability():
    from gateway.orchestration.t3.projection import steerable

    run = dict(id='r', rootNodeId='n', activeAttemptId='a', status='running', providerInstanceId='p')
    identity = ['pt', 's', 'codex', 'native']
    session: dict = dict(id='s', status='ready', capabilities=dict(turns=dict(supportsActiveSteering=True)))
    turn = dict(id='t', nodeId='n', providerThreadId='pt', runAttemptId='a', status='running', completedAt=None)
    attempt = dict(id='a', runId='r', providerThreadId='pt', rootNodeId='n', nativeThreadId='native',
                   providerTurnId='t', providerInstanceId='p', status='running', completedAt=None,
                   startedModes=dict(runtimeMode='approval-required'))
    data = dict(providerSessions=[session], providerTurns=[turn], attempts=[attempt])
    assert steerable(data, run, identity)
    assert not steerable(dict(data, attempts=[dict(attempt, startedModes={})]), run, identity)
    assert not steerable(data, dict(run, activeAttemptId='other'), identity)
    assert not steerable(dict(data, providerSessions=[session, session]), run, identity)
    assert not steerable(dict(data, providerTurns=[turn, turn]), run, identity)
    session['capabilities']['turns']['supportsActiveSteering'] = False
    assert not steerable(data, run, identity)


def test_native_identity_cannot_be_rebound_to_another_session_or_checkout():
    from gateway.orchestration.t3.projection import native

    run = dict(providerThreadId='pt', providerInstanceId='provider', modelSelection={'model': 'm'})
    thread = dict(id='t', activeProviderThreadId='pt', worktreePath='/work/one')
    provider = dict(id='pt', appThreadId='t', driver='codex', providerInstanceId='provider', providerSessionId='s',
                    nativeThreadRef=dict(nativeId='turn', strength='strong', driver='codex'))
    session = dict(id='s', driver='codex', providerInstanceId='provider', cwd='/work/one', model='m')
    data = dict(thread=thread, providerThreads=[provider], providerSessions=[session])
    assert native(data, run) == ['pt', 's', 'codex', 'turn']
    for changed in (dict(cwd='/work/two'), dict(driver='other'), dict(model='other'), dict(providerInstanceId='other')):
        assert not native(dict(data, providerSessions=[dict(session, **changed)]), run)
    assert not native(dict(data, providerThreads=[provider, provider]), run)
    assert not native(dict(data, thread=dict(thread, activeProviderThreadId='other')), run)

    # Codex can share one server process. Only the matching root scope is
    # evidence of the worktree for this run when its process cwd is different.
    shared = dict(data, providerSessions=[dict(session, cwd='/work/two')])
    target = dict(run, id='r', rootNodeId='root')
    scope = dict(kind='root_run', nodeId='root', threadId='t', runId='r', providerThreadId='pt', cwd='/work/one')
    assert native(dict(shared, checkpointScopes=[scope]), target) == ['pt', 's', 'codex', 'turn']
    for field in ('kind', 'nodeId', 'threadId', 'runId', 'providerThreadId', 'cwd'):
        assert not native(dict(shared, checkpointScopes=[{**scope, field: 'other'}]), target)

    remembered = native(data, run)
    offline = dict(shared, checkpointScopes=[scope], providerSessions=[])
    finished = dict(target, status='completed')
    assert native(offline, finished, remembered) == remembered
    assert not native(offline, finished)
    assert not native(offline, finished, ['pt', 's', 'codex', 'other'])
    assert not native(offline, dict(finished, status='waiting'), remembered)
    assert not native(dict(offline, checkpointScopes=[]), finished, remembered)
    assert not native(dict(offline, providerSessions=[session, session]), finished, remembered)
