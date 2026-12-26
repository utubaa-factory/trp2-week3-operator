import { afterEach, describe, expect, it } from 'vitest';
import { GaveUp, NoTool, Refused, type Decision, type EngineOptions } from '../src/engine.ts';
import { checkReply, DELIVER_STATUS, operatorTools, SESSION_STATE, type FrontDoorOptions } from '../src/frontdoor/contract.ts';
import type { StoredEvent } from '../src/store/events.ts';
import { fakeMail, mail, setup } from './helpers.ts';

/** Every reply against operator@1.0.0: the exact words, and that they are true. */
const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const c of closing.splice(0)) await c(); });

function open(o: { decide?: (e: StoredEvent) => Decision | Promise<Decision>; engine?: Partial<EngineOptions>; door?: Partial<FrontDoorOptions> } = {}) {
  const { engine } = setup({ now: Date.now, handler: () => async (e) => (e.event_key === 'session-start' ? {} : (o.decide?.(e) ?? {})), retry: { maxAttempts: 2, baseMs: 1, capMs: 2 }, ...o.engine });
  engine.sessions.stop('run-1', 'not part of these tests');
  engine.start(5);
  closing.push(() => engine.close());
  const door = operatorTools(engine, { info: { name: 'op', version: '1' }, waitMs: 1_000, ...o.door });
  const begin = () => door.start_session({ run_id: 'r9', client_name: 'F', brief: 'b', goal: { text: 't', measure: 'm' }, world: {}, virtual_now: 0 });
  const deliver = (event_id = 'e1', kind = 'mail.received', payload: unknown = { from: 'hana@fernway.test', body: 'hi' }) => door.deliver({ event_id, kind, virtual_now: 1, payload });
  return { engine, door, begin, deliver };
}
const sends = (e: unknown) => ({ engine: { services: { mail: fakeMail({ find: undefined, send: async () => { throw e; } }).service } }, decide: (x: StoredEvent): Decision => (x.event_key === 'e1' ? { actions: [mail()] } : {}) });

describe('the words of the contract', () => {
  it('are exactly these', () => {
    expect(DELIVER_STATUS.options).toEqual(['handled', 'deferred', 'ignored', 'accepted']);
    expect(SESSION_STATE.options).toEqual(['working', 'idle', 'stopped', 'restarting']);
  });
  it.each(['ok', 'done', 'Handled', 'error', '', undefined])('a deliver reply that says %s never leaves', (status) => {
    expect(() => checkReply('deliver', { event_id: 'e', status })).toThrow();
  });
  it.each(['ok', 'done', 'busy', 'running', undefined])('a status reply that says %s never leaves', (state) => {
    expect(() => checkReply('status', { state })).toThrow();
  });
  it.each([
    ['deliver', { status: 'handled' }], ['deliver', { event_id: 'e', status: 'handled', summary: 'x'.repeat(2001) }], ['deliver', { event_id: 'e', status: 'handled', extra: 1 }],
    ['start_session', { accepted: 'yes' }], ['stop', { stopped: true, open_actions: -1 }], ['describe', { contract: 'operator', contract_version: 1, name: 'a', version: '1' }],
  ] as const)('a %s reply with a missing, wrong or unknown field never leaves: %j', (tool, reply) => {
    expect(() => checkReply(tool, reply)).toThrow();
  });
});

describe('what deliver says', () => {
  it('handled: the work is done', async () => {
    const { delivered, service } = fakeMail();
    const c = open({ engine: { services: { mail: service } }, decide: (e) => (e.event_key === 'e1' ? { actions: [mail()] } : {}) });
    await c.begin();
    expect(await c.deliver()).toMatchObject({ event_id: 'e1', status: 'handled' });
    expect(delivered).toHaveLength(1);
  });
  it('handled: a tick, which only moves time', async () => {
    const c = open(); await c.begin();
    expect(await c.deliver('t', 'tick', {})).toMatchObject({ event_id: 't', status: 'handled' });
  });
  it('accepted: the time is up and the work is not', async () => {
    const c = open({ door: { waitMs: 60 }, decide: () => new Promise((r) => setTimeout(() => r({}), 300)) }); await c.begin();
    expect(await c.deliver()).toMatchObject({ event_id: 'e1', status: 'accepted' });
  });
  it('deferred: the event could not be worked out and waits for the owner', async () => {
    const c = open({ decide: (e) => { if (e.event_key === 'e1') throw new GaveUp('no usable answer'); return {}; } }); await c.begin();
    expect(await c.deliver()).toMatchObject({ event_id: 'e1', status: 'deferred' });
  });
  it.each([['refused', new Refused('no')], ['without a tool', new NoTool('none')], ['of unknown outcome', new Error('socket hang up')]])('deferred: a send that was %s is not called handled', async (_w, e) => {
    const c = open(sends(e)); await c.begin();
    const r = await c.deliver();
    expect(r).toMatchObject({ event_id: 'e1', status: 'deferred' });
    expect(await c.deliver()).toEqual(r);
  });
  it('ignored: no run is open, after a stop, and for a kind the contract does not name', async () => {
    const c = open();
    expect(await c.deliver('a')).toMatchObject({ event_id: 'a', status: 'ignored' });
    await c.begin();
    expect(await c.deliver('b', 'made.up', {})).toMatchObject({ event_id: 'b', status: 'ignored' });
    await c.door.stop({ stop_id: 's', reason: 'r' });
    expect(await c.deliver('c')).toMatchObject({ event_id: 'c', status: 'ignored' });
  });
  it('ignored: an error before the event was stored; the same event can still be delivered', async () => {
    let broken = true;
    const c = open({ door: { before: async () => { if (broken) throw new Error('disk full'); } } }); await c.begin();
    expect(await c.deliver()).toMatchObject({ event_id: 'e1', status: 'ignored' });
    broken = false;
    expect(await c.deliver()).toMatchObject({ event_id: 'e1', status: 'handled' });
  });
  it('accepted: an error after the event was stored; a repeat gets this first answer, also once the work is done', async () => {
    const c = open(); await c.begin();
    const receive = c.engine.receive.bind(c.engine);
    c.engine.receive = (async (f: () => Promise<unknown>) => { await receive(f as never); c.engine.receive = receive; throw new Error('disk full'); }) as typeof c.engine.receive;
    const first = await c.deliver();
    expect(first).toMatchObject({ event_id: 'e1', status: 'accepted' });
    await expect.poll(() => c.engine.busy('r9')).toBe(false);
    expect(await c.deliver()).toEqual(first);
    expect(c.engine.db.prepare("SELECT COUNT(*) n FROM event WHERE event_key='e1'").get()).toMatchObject({ n: 1 });
  });
  it('a repeat, also at the same moment, gets the first answer', async () => {
    const c = open(); await c.begin();
    const [a, b] = await Promise.all([c.deliver(), c.deliver()]);
    expect(b).toEqual(a);
    expect(await c.deliver()).toEqual(a);
    expect(c.engine.db.prepare("SELECT COUNT(*) n FROM event WHERE event_key='e1'").get()).toMatchObject({ n: 1 });
  });
});

describe('no number with a decimal point leaves: Sim Hours saves such a reply as empty', () => {
  /** Every number in the JSON as it is sent, outside of texts. */
  const numbers = (r: unknown): string[] => JSON.stringify(r).replace(/"(?:[^"\\]|\\.)*"/g, '""').match(/-?\d[\d.eE+-]*/g) ?? [];
  const sound = (r: unknown, id: string) => {
    expect(numbers(r).filter((n) => !/^-?\d+$/.test(n))).toEqual([]);
    expect(r).toMatchObject({ event_id: id, status: expect.stringMatching(/^(handled|deferred|ignored|accepted)$/) });
  };
  it('on every path: no run, done, unknown kind, not done, out of time, an error, a repeat, after a stop', async () => {
    const done = open(); sound(await done.deliver('a'), 'a');
    await done.begin();
    const first = await done.deliver('b'); sound(first, 'b');
    expect(JSON.stringify(await done.deliver('b'))).toBe(JSON.stringify(first));
    sound(await done.deliver('c', 'made.up', {}), 'c'); sound(await done.deliver('t', 'tick', {}), 't');
    const failed = open(sends(new Refused('no'))); await failed.begin(); sound(await failed.deliver(), 'e1');
    const slow = open({ door: { waitMs: 60 }, decide: () => new Promise((r) => setTimeout(() => r({}), 300)) }); await slow.begin(); sound(await slow.deliver(), 'e1');
    const broken = open({ door: { before: async () => { throw new Error('disk full'); } } }); await broken.begin(); sound(await broken.deliver(), 'e1');
    await done.door.stop({ stop_id: 's', reason: 'r' }); sound(await done.deliver('d'), 'd');
  });
  it('an old saved reply that holds one is sent without it, the same each time, and nothing is done again', async () => {
    const seen: unknown[] = [];
    const c = open({ door: { log: (m, x) => seen.push([m, x]) } }); await c.begin();
    c.engine.sessions.remember('r9', 'deliver', 'old', { event_id: 'old', status: 'handled', ack: [0.5, 2], usage: { tokens_in: 12, cost_usd: 0.25, deep: [{ x: 1.5, y: 3 }] } });
    const r = await c.deliver('old');
    expect(r).toEqual({ event_id: 'old', status: 'handled', ack: ['0.5', 2], usage: { tokens_in: 12, deep: [{ y: 3 }] } });
    expect(await c.deliver('old')).toEqual(r);
    expect(seen[0]).toEqual(['decimal taken out of a reply', { tool: 'deliver', fields: ['ack.0', 'usage.cost_usd', 'usage.deep.0.x'] }]);
    expect(c.engine.db.prepare("SELECT COUNT(*) n FROM event WHERE event_key='old'").get()).toMatchObject({ n: 0 });
  });
});

describe('what status says', () => {
  it('idle before and after work, stopped after a stop', async () => {
    const c = open(); await c.begin();
    await expect.poll(() => c.door.status({})).toEqual({ state: 'idle' });
    await c.door.stop({ stop_id: 's', reason: 'r' });
    expect(await c.door.status({})).toEqual({ state: 'stopped' });
  });
  it('working from the moment an event is at the door', async () => {
    const c = open({ door: { before: () => new Promise((r) => setTimeout(r, 150)) } }); await c.begin();
    await expect.poll(() => c.door.status({})).toEqual({ state: 'idle' });
    const d = c.deliver();
    expect(await c.door.status({})).toEqual({ state: 'working' });
    await d;
  });
  it('restarting while the process goes down or comes back, and a stop still shows', async () => {
    const c = open({ door: { restarting: () => true } }); await c.begin();
    expect(await c.door.status({})).toEqual({ state: 'restarting' });
    await c.door.stop({ stop_id: 's', reason: 'r' });
    expect(await c.door.status({})).toEqual({ state: 'stopped' });
  });
});
