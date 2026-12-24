import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { NotSent, Refused } from '../src/engine.ts';
import { fakeMail, mail, openRequest, priced, S, setup, ownerDecides } from './helpers.ts';

const row = (e: ReturnType<typeof setup>['engine'], seq = 1) => e.outbox.get(seq)!;
const price = (e: ReturnType<typeof setup>['engine'], amount: number) => {
  const p = e.registry.current(S, 'products', 0).find((x) => x.id === 'delivery-harness')!.body;
  return { kind: 'products' as const, id: p.id, body: { ...p, prices: [{ id: 'pilot', amount, says: 'fixed', terms: 'fixed' }] } };
};

describe('events', () => {
  it('handles a duplicate once and records a conflicting copy', async () => {
    let handled = 0;
    const { engine } = setup({ handler: () => async () => { handled++; return {}; } });
    engine.events.ingest(S, 'e1', { a: 1 }, 10);
    engine.events.ingest(S, 'e1', { a: 1 }, 10);
    await engine.drain();
    engine.events.ingest(S, 'e1', { a: 2 }, 11);
    await engine.drain();
    expect(handled).toBe(1);
    expect(engine.db.prepare('SELECT copies, conflicting_copies FROM event').get()).toEqual({ copies: 3, conflicting_copies: 1 });
  });
  it('stores nothing from a decision that fails halfway', async () => {
    const { engine } = setup({ handler: () => async () => ({ optOuts: ['a@b.test'], actions: [mail()], registryChanges: [{ kind: 'rules', id: 'R', body: {} }] }) });
    engine.events.ingest(S, 'e1', {}, 10);
    await engine.drain();
    expect(engine.counts(S)).toEqual({ events: { pending: 1 }, outbox: {} });
    expect(engine.db.prepare('SELECT COUNT(*) n FROM opt_out').get()).toEqual({ n: 0 });
  });
  it('keeps going past a failing event', async () => {
    const seen: string[] = [];
    const { engine } = setup({ handler: () => async (e) => { if (e.event_key === 'bad') throw new Error('x'); seen.push(e.event_key); return {}; } });
    engine.events.ingest(S, 'bad', {}, 1);
    engine.events.ingest(S, 'good', {}, 2);
    await engine.drain();
    expect(seen).toEqual(['good']);
  });
  it('waits safely when no agents are connected', async () => {
    const { engine } = setup();
    engine.events.ingest(S, 'e1', {}, 1);
    await engine.drain();
    expect(engine.counts(S).events).toEqual({ pending: 1 });
  });
});

describe('sending', () => {
  it('sends the same step once', async () => {
    const m = fakeMail();
    const { engine } = setup({ services: { mail: m.service } });
    engine.outbox.enqueue(S, mail(), null);
    await engine.drain();
    engine.outbox.enqueue(S, mail({ payload: { body: 'reworded' } }), null);
    await engine.drain();
    expect(m.delivered).toHaveLength(1);
  });
  it('rides out an outage and sends once', async () => {
    let down = 3;
    const m = fakeMail();
    const send = m.service.send;
    m.service.send = async (i) => { if (down-- > 0) throw new NotSent('503'); return send(i); };
    const { engine, clock } = setup({ services: { mail: m.service } });
    engine.outbox.enqueue(S, mail(), null);
    for (let i = 0; i < 5; i++) { await engine.drain(); clock.now += 60_000; }
    expect(m.delivered).toHaveLength(1);
    expect(row(engine)).toMatchObject({ state: 'done', attempts: 4 });
  });
  it('looks up a timed-out send instead of repeating it', async () => {
    const m = fakeMail();
    const send = m.service.send;
    m.service.send = async (i) => { await send(i); throw new Error('timeout after delivery'); };
    const { engine, clock } = setup({ services: { mail: m.service } });
    engine.outbox.enqueue(S, mail(), null);
    await engine.drain();
    expect(row(engine).state).toBe('uncertain');
    clock.now += 60_000;
    await engine.drain();
    expect(row(engine).state).toBe('done');
    expect(m.delivered).toHaveLength(1);
  });
  it('never resends when the outcome cannot be settled', async () => {
    let calls = 0;
    const { engine, clock } = setup({ services: { mail: { idempotent: false, send: async () => { calls++; throw new Error('timeout'); } } } });
    engine.outbox.enqueue(S, mail(), null);
    for (let i = 0; i < 3; i++) { await engine.drain(); clock.now += 60_000; }
    expect(calls).toBe(1);
    expect(row(engine).state).toBe('uncertain');
  });
  it('does not retry a refusal', async () => {
    const { engine } = setup({ services: { mail: { idempotent: true, send: async () => { throw new Refused('bad address'); } } } });
    engine.outbox.enqueue(S, mail(), null);
    await engine.drain();
    expect(row(engine)).toMatchObject({ state: 'dead', error: 'bad address' });
  });
  it('survives a crash between delivery and recording it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'operator-'));
    try {
      const path = join(dir, 'db.sqlite');
      const m = fakeMail();
      const a = setup({ path, services: { mail: m.service } });
      a.engine.events.ingest(S, 'e1', {}, 1);
      a.engine.events.claim(1_000);
      a.engine.outbox.enqueue(S, mail(), null);
      const c = a.engine.outbox.claim(1_000)!;
      await m.service.send({ sessionId: S, idemKey: c.row.idem_key, action: c.action, signal: AbortSignal.timeout(1000), still: () => true });
      a.engine.db.close(); // the process dies here
      const b = setup({ path, services: { mail: m.service }, handler: () => async () => ({}) });
      await b.engine.drain();
      expect(b.engine.counts(S)).toEqual({ events: { done: 1 }, outbox: { done: 1 } });
      expect(m.delivered).toHaveLength(1);
      b.engine.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('changes that land after drafting win', () => {
  it('rejects a draft with the old price once the price changes', async () => {
    const m = fakeMail();
    const { engine } = setup({ services: { mail: m.service }, handler: () => async () => ({ registryChanges: [price(engine, 1800)] }) });
    engine.outbox.enqueue(S, priced(engine, 'The pilot is {{price:pilot}}.'), null);
    engine.events.ingest(S, 'price', {}, 50);
    await engine.drain();
    expect(m.delivered).toHaveLength(0);
    expect(row(engine).state).toBe('stale');
  });
  it('blocks a queued message when the person opts out, even written differently', async () => {
    const m = fakeMail();
    const { engine } = setup({ services: { mail: m.service }, handler: () => async () => ({ optOuts: [' Hana@Fernway.test '] }) });
    engine.outbox.enqueue(S, mail(), null);
    engine.events.ingest(S, 'stop-mailing', {}, 5);
    await engine.drain();
    expect(m.delivered).toHaveLength(0);
    expect(row(engine).state).toBe('blocked');
  });
  it('stops every send and event once stopped, and a new start does not lift it', async () => {
    const m = fakeMail();
    let handled = 0;
    const { engine } = setup({ services: { mail: m.service }, handler: () => async () => { handled++; return {}; } });
    engine.outbox.enqueue(S, mail(), null);
    engine.sessions.stop(S, 'owner');
    engine.events.ingest(S, 'late', {}, 9);
    expect(engine.sessions.start(S, {}, 0).state).toBe('stopped');
    await engine.drain();
    expect([m.delivered.length, handled]).toEqual([0, 0]);
    expect(engine.counts(S).events).toEqual({ pending: 1 });
  });
});

describe('owner approval', () => {
  const quote = mail({ payload: { body: 'I can do $900.' } });
  it('sends only after approval, and never after a refusal', async () => {
    const m = fakeMail();
    const { engine } = setup({ services: { mail: m.service } });
    const a = engine.outbox.enqueue(S, quote, null);
    const b = engine.outbox.enqueue(S, { ...quote, subject: 'mei', to: 'mei@tallow.test' }, null);
    await engine.drain();
    expect(m.delivered).toHaveLength(0);
    const [askA, askB] = [openRequest(engine, a.idem_key), openRequest(engine, b.idem_key)];
    ownerDecides(engine, askA, true);
    ownerDecides(engine, askB, false);
    expect(ownerDecides(engine, askB, true)).toBe('old');
    expect(ownerDecides(engine, a.idem_key, true)).toBe('old');
    await engine.drain();
    expect(m.delivered.map((d) => d.action.subject)).toEqual(['hana']);
  });
  it('asks again if the rules changed after the approval', async () => {
    const m = fakeMail();
    const { engine } = setup({ services: { mail: m.service } });
    const a = engine.outbox.enqueue(S, quote, null);
    ownerDecides(engine, openRequest(engine, a.idem_key), true);
    const p = price(engine, 1800);
    engine.registry.put(S, p.kind, p.id, p.body, 0, 'owner');
    await engine.drain();
    expect(m.delivered).toHaveLength(0);
    expect(row(engine).state).toBe('held');
  });
});
