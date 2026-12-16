import asyncio

import pytest

from gateway.orchestration.handoff.state import Desk, Scope
from persistence.core.errors import AuthorityRefusal


@pytest.mark.asyncio
async def test_only_exact_owner_may_skip_once(tmp_path):
    desk = Desk(tmp_path)
    owner = Scope('profile', 'bot', 'alice')
    task = asyncio.create_task(desk.wait(owner, 'admission', 'layout', lambda: True))
    await asyncio.sleep(0)
    card = await desk.view(owner)
    assert card['status'] == 'unsupported'
    assert not await desk.view(Scope('profile', 'bot', 'other'))
    for action in ['take', 'done']:
        with pytest.raises(AuthorityRefusal):
            await desk.act(owner, card['id'], action, 'one')
    await desk.act(owner, card['id'], 'skip', 'one')
    assert (await task)['status'] == 'skipped'
    with pytest.raises(AuthorityRefusal):
        await desk.act(owner, card['id'], 'skip', 'one')

@pytest.mark.asyncio
async def test_take_fences_other_clients_and_restart(tmp_path):
    from gateway.orchestration.handoff.broker import Gate
    gate = Gate('isolated', lambda: True)
    gate.reserve('one', 200)
    watch = await gate.issue('one', False)
    take = await gate.issue('one', True)
    assert not gate.consume(watch, False)
    assert not gate.consume(take, False)
    assert gate.consume(take, True)
    assert not gate.consume(take, True)
    with pytest.raises(ValueError):
        await gate.issue('one', True)
    with pytest.raises(ValueError):
        gate.reserve('other', 100)
    await gate.release('one', False)
    assert not gate.consume(take, True)

@pytest.mark.asyncio
async def test_duplicate_waiter_restart_and_stale_client(tmp_path):
    owner = Scope('profile', 'bot', 'alice')
    desk = Desk(tmp_path)
    row = await desk.offer(owner, 'a', 'layout', lambda: True)
    with pytest.raises(AuthorityRefusal):
        await desk.offer(owner, 'a', 'layout', lambda: True)
    new = Desk(tmp_path)
    assert (await new.view(owner))['status'] == 'interrupted'
    with pytest.raises(AuthorityRefusal):
        await new.act(owner, row['id'], 'skip', 'client')
    await new.offer(owner, 'b', 'private', lambda: True)
    await new.cancel(owner)
    with pytest.raises(AuthorityRefusal):
        await new.offer(owner, 'a', 'layout', lambda: True)

@pytest.mark.asyncio
async def test_guard_blocks_automation_and_unsafe_handback(tmp_path):
    from gateway.orchestration.handoff.relay import Relay
    from gateway.orchestration.handoff.broker import Gate
    gate = Gate('lab', lambda: True)
    async def inspect(step):
        return False
    relay = Relay(gate, 'https://relay.invalid', inspect, None, lambda scope: True)
    store = Desk(tmp_path, relay)
    owner = Scope('profile', 'bot', 'alice')
    row = await store.offer(owner, 'turn', 'color', lambda: True)
    with pytest.raises(AuthorityRefusal):
        async with relay.automation():
            pytest.fail('automation entered')
    await store.act(owner, row['id'], 'take', 'c')
    with pytest.raises(AuthorityRefusal):
        await store.act(owner, row['id'], 'done', 'other')
    with pytest.raises(AuthorityRefusal):
        await store.act(owner, row['id'], 'done', 'c')
    assert (await store.view(owner))['status'] == 'interrupted'
    assert gate.owner == row['id']

@pytest.mark.asyncio
async def test_lease_survives_relay_restart_and_timeout(tmp_path):
    from gateway.orchestration.handoff.broker import Gate
    from gateway.orchestration.handoff.relay import Relay
    journal = tmp_path / 'relay.json'
    gate = Gate('lab', lambda: True, journal)
    gate.reserve('one', 120)
    gate.deadline = 0
    assert not gate.valid('one')
    restarted = Gate('lab', lambda: True, journal)
    with pytest.raises(ValueError):
        restarted.reserve('two', 120)
    with pytest.raises(AuthorityRefusal):
        async with Relay(restarted, '', None, None, None).automation():
            pytest.fail('restart returned control')


@pytest.mark.asyncio
async def test_two_humans_race_and_expiry_is_not_skip(tmp_path):
    from gateway.orchestration.handoff.broker import Gate
    from gateway.orchestration.handoff.relay import Relay, allowed
    gate = Gate('lab', lambda: True)
    store = Desk(tmp_path, Relay(gate, '', None, None, lambda scope: True))
    scope = Scope('profile', 'parent', 'owner')
    row = await store.offer(scope, 'one', 'layout', lambda: True)
    outcomes = await asyncio.gather(*(store.act(scope, row['id'], 'take', client) for client in ('a','b')),
                                    return_exceptions=True)
    assert sum(isinstance(result, AuthorityRefusal) for result in outcomes) == 1
    row['expires'] = 0
    assert (await store.view(scope))['status'] == 'interrupted'
    assert gate.owner and not gate.valid(gate.owner)
    for code in [1, 2, 3, 4, 5, 6, 7, 8]:
        frame = b'NSL1\x01\x03' + bytes(10) + (16).to_bytes(4, 'big') + bytes([code]) + bytes(15)
        assert not allowed(frame, False)
        assert allowed(frame, True) == (3 <= code <= 7)

@pytest.mark.asyncio
async def test_lost_heartbeat_cannot_be_renewed(tmp_path):
    from gateway.orchestration.handoff.broker import Gate
    gate = Gate('isolated', lambda: True, tmp_path / 'lease')
    gate.reserve('one', 120)
    token = await gate.issue('one', True)
    gate.heartbeat('one')
    gate.pulse = 0
    assert not gate.consume(token, True)
    with pytest.raises(ValueError):
        gate.heartbeat('one')
    with pytest.raises(ValueError):
        await gate.release('one', True)
    with pytest.raises(ValueError):
        await gate.release('one', False)
    assert gate.owner == 'one'
