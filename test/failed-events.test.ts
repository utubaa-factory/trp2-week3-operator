import { describe, expect, it } from 'vitest';
import type { ActionInput } from '../src/policy/gate.ts';
import { S } from './helpers.ts';
import { nothing, world } from './world.ts';

/** Hana's mail cannot be handled while `broken` is on. */
async function givenUp() {
  const net = { broken: true };
  const w = world((agent, t) => {
    if (agent === 'conversation' && /They just wrote/.test(t)) {
      if (net.broken) throw new Error('model answer could not be read');
      return [['send_mail', { subject: 'Re', body: 'Here is your answer.' }]];
    }
    return nothing;
  });
  const settle = async () => { for (let i = 0; i < 8; i++) await w.drain(); };
  const asks = () => w.sent.filter((a) => a.kind === 'ask_owner');
  /** The key the owner's service received the question under, which is what an answer refers to. */
  const ref = (a: ActionInput) => (w.engine.db.prepare("SELECT idem_key FROM outbox WHERE kind='ask_owner' AND json_extract(action,'$.step')=?").get(a.step) as { idem_key: string }).idem_key;
  const mayWrite = () => w.engine.db.prepare("SELECT 1 FROM event WHERE hold IS NOT NULL AND state<>'done'").get() === undefined;
  await w.prospect();
  w.engine.events.ingest(S, 'bad-mail', { type: 'mail_received', from: 'hana@fernway.test', body: 'Can you do this by March?' }, 5, { hold: 'x' });
  await settle();
  return { w, net, settle, asks, ref, mayWrite, state: () => (w.engine.db.prepare("SELECT state FROM event WHERE event_key='bad-mail'").get() as { state: string }).state };
}

describe('an event we had to give up on', () => {
  it('asks the owner once, with what happened and what is on hold', async () => {
    const f = await givenUp();
    await f.settle();
    expect(f.state()).toBe('dead');
    expect(f.asks()).toHaveLength(1);
    const q = String(f.asks()[0]!.payload!.question);
    for (const part of ['Can you do this by March?', 'could not be read', 'Hana', 'on hold']) expect(q).toContain(part);
    expect(f.mayWrite()).toBe(false);
  });
  it('yes: tries again and finishes the work once', async () => {
    const f = await givenUp();
    f.net.broken = false;
    await f.w.owner(f.ref(f.asks()[0]!), true);
    await f.w.owner(f.ref(f.asks()[0]!), true);
    expect(f.state()).toBe('done');
    expect(f.w.mails()).toEqual(['Here is your answer.']);
    expect(f.mayWrite()).toBe(true);
  });
  it('yes, but it fails again: asks again', async () => {
    const f = await givenUp();
    await f.w.owner(f.ref(f.asks()[0]!), true);
    await f.settle();
    expect(f.state()).toBe('dead');
    expect(f.asks()).toHaveLength(2);
  });
  it('no: skips it and lifts the hold, and a later yes does not bring it back', async () => {
    const f = await givenUp();
    await f.w.owner(f.ref(f.asks()[0]!), false);
    expect(f.state()).toBe('done');
    expect(f.mayWrite()).toBe(true);
    f.net.broken = false;
    await f.w.owner(f.ref(f.asks()[0]!), true);
    expect(f.w.mails()).toEqual([]);
    expect(f.w.notes()).toContain('older version');
  });
});
