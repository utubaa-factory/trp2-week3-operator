import { describe, expect, it } from 'vitest';
import { team } from '../src/agents/team.ts';
import type { Service } from '../src/engine.ts';
import { mail, S, setup } from './helpers.ts';

/** Every call times out for us, but the service still carries it out: only later, when `land()` runs. */
function slowShop(over: Partial<Service> = {}) {
  const inFlight: string[] = [];
  const delivered: string[] = [];
  let sends = 0;
  const service: Service = {
    idempotent: false,
    send: async ({ idemKey }) => { sends++; inFlight.push(idemKey); throw new Error('timed out'); },
    find: async ({ idemKey }) => (delivered.includes(idemKey) ? {} : null),
    ...over,
  };
  const asked: string[] = [];
  const owner: Service = { idempotent: true, send: async ({ idemKey, action }) => { if (action.kind === 'ask_owner') asked.push(idemKey); return {}; } };
  const { engine, clock } = setup({ handler: team({ generate: async () => { throw new Error('no model needed'); } }), services: { mail: service, approvals: owner } });
  engine.outbox.enqueue(S, mail(), null);
  let n = 0;
  return {
    engine, clock, delivered, asked, sends: () => sends,
    land: () => delivered.push(...inFlight.splice(0)),
    settle: async (rounds = 20) => { for (let i = 0; i < rounds; i++) { await engine.drain(); clock.now += 61_000; } },
    answer: async (ref: string, approve: boolean) => { engine.events.ingest(S, `answer-${++n}`, { type: 'owner_decision', ref, approve }, 1); await engine.drain(); },
  };
}

describe('a send that lands after we stopped waiting', () => {
  it('is not repeated just because a lookup cannot see it yet; the owner is asked instead', async () => {
    const w = slowShop();
    await w.settle(30);
    expect([w.sends(), w.asked.length]).toEqual([1, 1]);
    w.land();
    await w.settle();
    expect(w.engine.outbox.get(1)!.state).toBe('done');
    expect(w.delivered).toHaveLength(1);
  });
  it('is looked up once more before it is repeated on a yes', async () => {
    const w = slowShop();
    await w.settle(30);
    w.land();
    await w.answer(w.asked[0]!, true);
    await w.settle();
    expect([w.sends(), w.delivered.length]).toEqual([1, 1]);
  });
  it('is repeated without asking only after the time the service itself promises, never earlier', async () => {
    const w = slowShop({ lookupFinalMs: 5 * 60_000 });
    await w.settle(4);
    expect(w.sends()).toBe(1);
    await w.settle(3);
    expect(w.sends()).toBe(2);
    expect(w.asked).toEqual([]);
  });
  it('is repeated freely when the service recognises our key', async () => {
    const w = slowShop({ idempotent: true });
    await w.settle(3);
    expect(w.sends()).toBeGreaterThan(1);
  });
});
