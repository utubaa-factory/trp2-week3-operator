import { describe, expect, it } from 'vitest';
import { team } from '../src/agents/team.ts';
import { NotSent, Refused, type Service } from '../src/engine.ts';
import type { ActionInput } from '../src/policy/gate.ts';
import { mail, openRequest, S, setup, ownerDecides } from './helpers.ts';

type Mode = 'ok' | 'refuse' | 'down' | 'lost';
/** `lost`: the mail is delivered but the answer never comes back. */
function shop(o: { mode: Mode; find?: 'works' | 'broken'; owner?: Mode; path?: string }) {
  const net = { ...o };
  const delivered: string[] = [];
  const asked: { key: string; action: ActionInput }[] = [];
  const act = (mode: Mode, deliver: () => void) => {
    if (mode === 'refuse') throw new Refused('address does not exist');
    if (mode === 'down') throw new NotSent('503');
    deliver();
    if (mode === 'lost') throw new Error('timed out');
    return {};
  };
  const outside: Service = {
    idempotent: false,
    send: async ({ idemKey }) => act(net.mode, () => delivered.push(idemKey)),
    ...(o.find ? { find: async ({ idemKey }: { idemKey: string }) => { if (net.find === 'broken') throw new Error('lookup down'); return delivered.includes(idemKey) ? {} : null; } } : {}),
  };
  const owner: Service = { idempotent: false, send: async ({ idemKey, action }) => act(net.owner ?? 'ok', () => asked.push({ key: idemKey, action })) };
  const { engine, clock } = setup({ handler: team({ generate: async () => { throw new Error('no model needed'); } }), services: { mail: outside, delivery: outside, calendar: outside, approvals: owner, pipeline: outside } });
  engine.db.prepare("INSERT INTO prospect (session_id,id,name,email,stage) VALUES (?,'hana','Hana','hana@fernway.test','pilot_agreed')").run(S);
  const settle = async (rounds = 20) => { for (let i = 0; i < rounds; i++) { await engine.drain(); clock.now += 61_000; } };
  let n = 0;
  return {
    engine, net, delivered, settle, asked,
    questions: () => asked.filter((a) => a.action.kind === 'ask_owner').map((a) => ({ key: a.key, text: String(a.action.payload!.question) })),
    notes: () => JSON.stringify(asked.filter((a) => a.action.kind === 'notify_owner')),
    answer: async (ref: string, approve: boolean) => { engine.events.ingest(S, `answer-${++n}`, { type: 'owner_decision', ref, approve }, 1); await settle(3); },
    state: (seq = 1) => engine.outbox.get(seq)!.state,
  };
}
const hello = mail({ payload: { subject: 'Hi', body: 'Hello Hana' } });

describe('a send that failed for certain', () => {
  it.each(['refuse', 'down'] as const)('asks the owner once (%s)', async (mode) => {
    const w = shop({ mode });
    w.engine.outbox.enqueue(S, hello, null);
    await w.settle(40);
    expect(w.state()).toBe('dead');
    expect(w.questions()).toHaveLength(1);
    for (const part of ['Hana', 'Hello Hana', mode === 'refuse' ? 'address does not exist' : '503', 'was not sent']) expect(w.questions()[0]!.text).toContain(part);
  });
  it('yes: sends it once, however often the owner says yes', async () => {
    const w = shop({ mode: 'refuse' });
    w.engine.outbox.enqueue(S, hello, null);
    await w.settle();
    w.net.mode = 'ok';
    const q = w.questions()[0]!.key;
    await w.answer(q, true);
    await w.answer(q, true);
    expect(w.delivered).toHaveLength(1);
    expect(w.notes()).toContain('older version');
  });
  it('asks again if it fails again, and an old yes does not answer the new question', async () => {
    const w = shop({ mode: 'refuse' });
    w.engine.outbox.enqueue(S, hello, null);
    await w.settle();
    const first = w.questions()[0]!.key;
    await w.answer(first, true);
    expect(w.questions()).toHaveLength(2);
    w.net.mode = 'ok';
    await w.answer(first, true);
    expect(w.delivered).toHaveLength(0);
    await w.answer(w.questions()[1]!.key, true);
    expect(w.delivered).toHaveLength(1);
  });
  it('no: leaves it, for good', async () => {
    const w = shop({ mode: 'refuse' });
    w.engine.outbox.enqueue(S, hello, null);
    await w.settle();
    w.net.mode = 'ok';
    const q = w.questions()[0]!.key;
    await w.answer(q, false);
    await w.answer(q, true);
    expect(w.delivered).toEqual([]);
    expect(w.questions()).toHaveLength(1);
  });
  it('checks the rules again before a retry', async () => {
    const w = shop({ mode: 'refuse' });
    w.engine.outbox.enqueue(S, hello, null);
    await w.settle();
    w.net.mode = 'ok';
    w.engine.events.ingest(S, 'stop', { type: 'mail_received', from: 'hana@fernway.test', body: 'unsubscribe' }, 1);
    await w.answer(w.questions()[0]!.key, true);
    expect(w.delivered).not.toContain(w.engine.outbox.get(1)!.idem_key);
    expect(w.state()).toBe('blocked');
  });
  it('does not send an old mail after a newer one', async () => {
    const w = shop({ mode: 'refuse' });
    w.engine.outbox.enqueue(S, hello, null);
    await w.settle();
    w.net.mode = 'ok';
    w.engine.events.put(S, 'x', {}, 1);
    const ev = w.engine.db.prepare("SELECT seq FROM event WHERE event_key='x'").get() as { seq: number };
    w.engine.events.done(ev.seq);
    const newer = w.engine.outbox.enqueue(S, mail({ step: 'x', payload: { body: 'Newer' } }), ev.seq);
    await w.settle(2);
    await w.answer(w.questions()[0]!.key, true);
    expect(w.delivered).toEqual([newer.idem_key]);
  });
});

describe('a send that may have happened', () => {
  it('warns the owner that a retry could repeat it, and never repeats it on its own', async () => {
    const w = shop({ mode: 'lost' });
    w.engine.outbox.enqueue(S, hello, null);
    await w.settle();
    expect(w.delivered).toHaveLength(1);
    expect(w.questions()).toHaveLength(1);
    expect(w.questions()[0]!.text).toMatch(/may have (?:gone out|happened)/);
    expect(w.questions()[0]!.text).toContain('twice');
    await w.answer(w.questions()[0]!.key, false);
    await w.settle();
    expect(w.delivered).toHaveLength(1);
    expect(w.questions()).toHaveLength(1);
  });
  it('does not bother the owner when a lookup settles it', async () => {
    const w = shop({ mode: 'lost', find: 'works' });
    w.engine.outbox.enqueue(S, hello, null);
    await w.settle();
    expect([w.state(), w.questions().length, w.delivered.length]).toEqual(['done', 0, 1]);
  });
  it('asks when lookups keep failing, but still settles it if one works later', async () => {
    const w = shop({ mode: 'lost', find: 'broken' });
    w.engine.outbox.enqueue(S, hello, null);
    await w.settle(40);
    expect(w.questions()).toHaveLength(1);
    w.net.find = 'works';
    await w.settle();
    expect(w.state()).toBe('done');
    await w.answer(w.questions()[0]!.key, true);
    expect(w.delivered).toHaveLength(1);
  });
  it('asks about a send that was cut off by a crash', async () => {
    const w = shop({ mode: 'ok' });
    w.engine.outbox.enqueue(S, hello, null);
    w.engine.outbox.claim(1_000);
    const { engine: again } = { engine: new (w.engine.constructor as typeof import('../src/engine.ts').Engine)(w.engine.db, { seed: [], services: { mail: { idempotent: false, send: async () => ({}) } } }) };
    expect(again.outbox.get(1)!.state).toBe('uncertain');
    expect((again.db.prepare("SELECT COUNT(*) n FROM outbox WHERE kind='ask_owner'").get() as { n: number }).n).toBe(1);
  });
  it('keeps an approved order approved for the retry, and places it once', async () => {
    const w = shop({ mode: 'refuse' });
    const o = w.engine.outbox.enqueue(S, { kind: 'place_order', subject: 'hana', step: 'order/x', product_id: 'delivery-harness', payload: { request: 'Routes' } }, null);
    ownerDecides(w.engine, openRequest(w.engine, o.idem_key), true);
    await w.settle();
    w.net.mode = 'ok';
    await w.answer(w.questions()[0]!.key, true);
    expect(w.delivered.filter((k) => k === o.idem_key)).toHaveLength(1);
  });
});

describe('messages to the owner themselves', () => {
  it('keep being tried through a long outage, without questions about questions', async () => {
    const w = shop({ mode: 'refuse', owner: 'down' });
    w.engine.outbox.enqueue(S, hello, null);
    await w.settle(40);
    expect(w.asked).toEqual([]);
    w.net.owner = 'ok';
    await w.settle();
    expect(w.asked).toHaveLength(1);
  });
  it('are repeated when we cannot tell if they arrived, because a missed question is worse than a repeated one', async () => {
    const w = shop({ mode: 'refuse', owner: 'lost' });
    w.engine.outbox.enqueue(S, hello, null);
    await w.settle(3);
    w.net.owner = 'ok';
    await w.settle();
    expect(new Set(w.asked.map((a) => a.key)).size).toBe(1);
    expect(w.engine.db.prepare("SELECT state FROM outbox WHERE kind='ask_owner'").get()).toEqual({ state: 'done' });
  });
});
