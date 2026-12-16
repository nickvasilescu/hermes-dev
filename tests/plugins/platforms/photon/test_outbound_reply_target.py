"""Exercise the Photon sidecar's actual reply selection without a network connection."""
import subprocess


def test_outbound_reply_sender():
    script = """
    import assert from 'node:assert/strict';
    import * as routing from './plugins/platforms/photon/sidecar/send-format.mjs';
    const calls = [];
    const space = { id: 'here', send: value => calls.push(['flat',value]),
      getMessage: async id => { if(id === 'offline') throw Error('down'); return fetched.get(id); } };
    const message = (id, chat) => ({ id, space: {id: chat}, content: {type:'text'},
      reply(value) { calls.push([this.id,value]); } });
    const known = new Map([['a',message('a','here')],['b',message('b','elsewhere')]]);
    const fetched = new Map([['c',message('c','here')],['d',message('d','elsewhere')]]);
    const sender = id => routing.resolveSender(space,id,known);
    for (const id of ['a','b','c','d',undefined,'missing','offline']) {
      const { send, threaded } = await sender(id);
      assert.equal(threaded, id === 'a' || id === 'c');
      await send('hi');
    }
    assert.deepEqual(calls.map(c=>c[0]), ['a','flat','c','flat','flat','flat','flat']);
    const fail = message('err','here');
    fail.reply = async () => { throw Error('ambiguous send'); };
    known.set('err',fail);
    await assert.rejects((await sender('err')).send('once'), /ambiguous send/);
    assert.equal(calls.length,7);

    // A cold lookup after reconnect can return a reaction for the same GUID
    // after setReaction. Keep the original around for the completion tapback.
    const original = message('original','here');
    const reactions = [];
    original.react = emoji => {
      reactions.push(emoji);
      fetched.set(original.id, {...original,content:{type:'reaction'}});
    };
    fetched.set(original.id,original);
    const lookup = id => routing.resolveMessage(space,id,known, m => known.set(m.id,m));
    for(const emoji of ['👀','👍']) {
      const target = await lookup('original');
      assert.equal(target,original);
      target.react(emoji);
    }
    assert.deepEqual(reactions,['👀','👍']);
    assert.equal(await lookup('b'),undefined);
    assert.equal(await lookup('d'),undefined);
    known.delete('original');
    assert.equal(await lookup('original'),undefined);
    """
    subprocess.run(["node", "--input-type=module", "-e", script], check=True)
