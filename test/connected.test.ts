import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { team } from '../src/agents/team.ts';
import { Engine } from '../src/engine.ts';
import { operatorTools } from '../src/frontdoor/contract.ts';
import { KINDS, toEvent } from '../src/frontdoor/events.ts';
import type { Model } from '../src/model/model.ts';
import { contactHash } from '../src/policy/gate.ts';
import { openDb } from '../src/store/db.ts';
import { matchTools, type WorldTool } from '../src/world/match.ts';
import { samplesOf } from '../src/world/samples.ts';
import { World } from '../src/world/world.ts';
import type { WorldNeeds } from '../src/registry/schemas.ts';
import { fakeWorld, people, TOKEN, tool, usual, type FakeTool } from './fake-world.ts';
import { seed } from './helpers.ts';
import { nothing, type Call } from './world.ts';

/** The whole agent against a world it has never seen: only the models' answers are scripted. */
const closing: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const c of closing.splice(0).reverse()) await c(); });

const str = { type: 'string' };
const later = '2099-01-01T00:00:00Z';
const answers: Call[] = [['send_mail', { subject: 'The pilot', body: 'The pilot is {{price:pilot}}.', product_id: 'delivery-harness' }]];

async function connect(tools: Record<string, FakeTool | undefined>, o: { answer?: (agent: string, trigger: string) => Call[]; failLists?: number; expires_at?: unknown; waitMs?: number; run?: boolean } = {}) {
  const w = await fakeWorld(Object.values(tools).filter((t) => t !== undefined), o);
  closing.push(w.close);
  const model: Model = {
    generate: async (_r, req) => {
      const c = String(req.messages[0]!.content);
      return { model: 'scripted', text: '', inputTokens: 1, outputTokens: 1, listUsd: 0, messages: [], toolCalls: (o.answer ?? ((a) => (a === 'conversation' ? answers : nothing)))(req.agent, c.slice(c.indexOf('# trigger'))).map(([name, input], i) => ({ id: `c${i}`, name, input })) };
    },
  };
  let logs = '';
  const log = (m: string, x?: object) => { logs += JSON.stringify([m, x]); };
  const db = openDb(':memory:');
  const world = new World(db, { log, retryMs: 20 });
  const engine = new Engine(db, { seed, handler: team(model), services: world.services(), mayWrite: (s) => world.ready(s), log, retry: { maxAttempts: 4, baseMs: 20, capMs: 50 } });
  world.attach(engine);
  engine.start(5);
  closing.push(() => world.close(), () => engine.close());
  const door = operatorTools(engine, { info: { name: 'op', version: '1' }, waitMs: o.waitMs ?? 2_000, onRun: (id) => world.open(id), about: (id, p) => world.about(id, p), emailOf: (id, p) => world.emailOf(id, p), secrets: ['whsec_very-secret'] });
  const start = () => door.start_session({ run_id: 'r1', brief: 'sell', goal: { text: 'calls', measure: 'calls' }, virtual_now: '2027-01-04T08:00:00Z', world: { mcp_url: w.url, operator_token: TOKEN, expires_at: o.expires_at ?? later } });
  if (o.run !== false) { await start(); await world.settled('r1'); await expect.poll(() => engine.busy('r1')).toBe(false); }
  const deliver = async (event_id: string, kind: string, payload?: unknown) => door.deliver({ event_id, kind, virtual_now: '2027-01-05T08:00:00Z', payload });
  const asks = (id = 'e1', body = 'What does the pilot cost?') => deliver(id, 'mail.received', { from: 'hana@fernway.test', subject: 'Hi', body, thread_id: 'th-9' });
  return { w, engine, world, door, db, start, deliver, asks, logs: () => logs, rows: (sql: string) => db.prepare(sql).all().map((r) => ({ ...r })) as Record<string, unknown>[] };
}

describe('finding the tools', () => {
  it('reads the list and the people, keeps names and schemas for this run, and answers a customer', async () => {
    const c = await connect(usual());
    expect(c.engine.crm.prospect('r1', 'p-hana')).toMatchObject({ name: 'Hana Okafor', email: 'hana@fernway.test', company: 'Fernway' });
    expect(await c.asks()).toMatchObject({ event_id: 'e1', status: 'handled' });
    expect(c.w.of('mail_send')).toEqual([{ to: 'hana@fernway.test', subject: 'The pilot', body: 'The pilot is $1,500 fixed.', idempotency_key: expect.stringMatching(/^[0-9a-f]{64}$/) }]);
    expect(c.w.of('pipeline_update')).toContainEqual({ contact_id: 'p-hana', stage: 'replied' });
    expect(c.rows("SELECT session_id, name, json_extract(input_schema,'$.required') required FROM world_tool WHERE name='mail_send'")).toEqual([{ session_id: 'r1', name: 'mail_send', required: '["to","subject","body"]' }]);
  });
  it('works with other names, other fields and lists instead of single values', async () => {
    const c = await connect({
      a: tool('OutboundDispatch', 'Sends one message by e-mail.', { recipients: { type: 'array', items: str }, message: str, subjectLine: str, thread_id: str, channel: { type: 'string', enum: ['email'] } }, ['recipients', 'message', 'channel']),
      b: tool('people.search', 'Find people in the market', {}, [], () => ({ result: { items: [{ id: 'x1', full_name: 'Hana Okafor', email_address: 'hana@fernway.test', organisation: 'Fernway' }] } })),
    });
    await c.asks();
    expect(c.w.of('OutboundDispatch')).toEqual([{ recipients: ['hana@fernway.test'], message: 'The pilot is $1,500 fixed.', subjectLine: 'The pilot', thread_id: 'th-9', channel: 'email' }]);
    expect(c.engine.crm.prospect('r1', 'x1')).toMatchObject({ name: 'Hana Okafor', company: 'Fernway' });
  });
  it('records a missing tool, uses nothing else in its place, and carries on', async () => {
    const c = await connect({ ...usual(), mail: undefined });
    expect(await c.asks()).toMatchObject({ event_id: 'e1', status: 'deferred' }); // the mail never went out, so not "handled"
    expect(c.w.calls.map((x) => x.name).filter((n) => !['crm_list_contacts', 'owner_notify', 'pipeline_update'].includes(n))).toEqual([]);
    expect(c.rows("SELECT state, error FROM outbox WHERE kind='send_mail'")).toEqual([{ state: 'dead', error: expect.stringContaining('no tool in this world fits mail') }]);
    expect(JSON.stringify(c.w.of('owner_notify'))).toContain('mail');
  });
  it('does not choose between two tools that fit equally well', async () => {
    const same = usual().mail!;
    const c = await connect({ ...usual(), twin: { ...same, name: 'email_send' } });
    await c.asks();
    expect([...c.w.of('mail_send'), ...c.w.of('email_send')]).toEqual([]);
    expect(c.logs()).toContain('fit equally well');
  });
  it('does not use a tool that requires something we do not have', async () => {
    const c = await connect({ ...usual(), mail: tool('mail_send', 'Send an email.', { to: str, body: str, campaign_code: str }, ['to', 'body', 'campaign_code']) });
    await c.asks();
    expect(c.w.of('mail_send')).toEqual([]);
    expect(c.logs()).toContain('campaign_code');
  });
  it('checks the input against the schema before each call', async () => {
    const c = await connect({ ...usual(), mail: tool('mail_send', 'Send an email.', { to: str, body: { type: 'string', maxLength: 5 } }, ['to', 'body']) });
    await c.asks();
    expect(c.w.of('mail_send')).toEqual([]);
    expect(c.rows("SELECT error FROM outbox WHERE kind='send_mail'")[0]!.error).toMatch(/body.*5 characters/);
  });
  it('tries again when tools/list fails, and writes nothing until it works', async () => {
    const c = await connect(usual(), { failLists: 3, run: false });
    const db = c.db;
    await c.start();
    expect(c.world.ready('r1')).toBe(false);
    db.exec('PRAGMA user_version');
    await expect.poll(() => c.world.ready('r1')).toBe(true);
    expect(c.w.lists).toBe(4);
    expect(await c.asks()).toMatchObject({ status: 'handled' });
    expect(c.w.of('mail_send')).toHaveLength(1);
  });
  it('holds what it wants to send while the list cannot be read, and answers "accepted"', async () => {
    const c = await connect(usual(), { failLists: 1e9, run: false });
    await c.start();
    expect(await c.asks()).toMatchObject({ event_id: 'e1', status: 'accepted' });
    expect(c.w.calls).toEqual([]);
    c.w.failLists = 0;
    await expect.poll(() => c.w.of('mail_send').length).toBe(1);
  });
});

describe('using the tools', () => {
  it("connects the owner's answer to the request it belongs to, by the world's own id", async () => {
    const order = tool('delivery_place_order', 'Place an order for a customer.', { contact_id: str, product_id: str }, ['contact_id', 'product_id'], () => ({ order_id: 'o-77' }));
    const c = await connect({ ...usual(), delivery: order }, { answer: (a) => (a === 'conversation' ? [['update_prospect', { stage: 'pilot_agreed', product_id: 'delivery-harness' }]] : a === 'pilot' ? [['place_order', { product_id: 'delivery-harness', request: 'five changes' }]] : nothing) });
    c.engine.record({ session_id: 'r1', seq: 1, virtual_ms: 0 } as never, [{ t: 'stage', subject: 'p-hana', stage: 'qualified' }]);
    await c.asks('e1', 'We agree to start the pilot.');
    expect(c.w.of('approvals_request')).toHaveLength(1);
    expect(JSON.stringify(c.w.of('approvals_request'))).toContain('Hana Okafor');
    expect(c.w.of('delivery_place_order')).toEqual([]);
    await c.deliver('e2', 'approval.decided', { approval_id: 'ap-1', decision: 'approved' });
    expect(c.w.of('delivery_place_order')).toEqual([{ contact_id: 'p-hana', product_id: 'delivery-harness' }]);
    await c.deliver('e3', 'delivery.updated', { order_id: 'o-77', status: 'delivered' }); // names no person
    expect(c.engine.crm.prospect('r1', 'p-hana')!.stage).toBe('delivered');
  });
  it('does not send to someone who opts out while we connect', async () => {
    const c = await connect(usual());
    const inner = c.world as unknown as { client: (id: string) => Promise<unknown>; call: (id: string, name: string, ...rest: unknown[]) => Promise<unknown> };
    const [client, call] = [inner.client.bind(c.world), inner.call.bind(c.world)];
    let mailing = false;
    let arrived = 0;
    inner.call = (id, name, ...rest) => { mailing = name === 'mail_send'; return call(id, name, ...rest); };
    inner.client = async (id) => {
      if (mailing && !arrived++) c.engine.events.ingest('r1', 'opt-out', { type: 'mail_received', from: 'hana@fernway.test', body: 'Please unsubscribe me.' }, null, { hold: contactHash('hana@fernway.test') });
      return client(id);
    };
    await c.asks(); // the answer passed every check and is on its way
    await expect.poll(() => c.engine.busy('r1')).toBe(false);
    expect(arrived).toBeGreaterThan(0); // it did come in that moment
    expect(c.w.of('mail_send')).toEqual([]);
  });
  it('tries again after an outage, and does not repeat a send that may have landed', async () => {
    let n = 0;
    const down = await connect({ ...usual(), mail: { ...usual().mail!, run: () => { if (++n < 3) throw new Error('mail service unavailable'); return {}; } } });
    await down.asks();
    expect(down.w.of('mail_send')).toHaveLength(3);
    const noKey = tool('mail_send', 'Send an email.', { to: str, body: str }, ['to', 'body'], async () => { throw new Error('internal timeout'); });
    const lost = await connect({ ...usual(), mail: noKey });
    await lost.asks();
    expect(lost.w.of('mail_send')).toHaveLength(1);
    expect(lost.rows("SELECT state FROM outbox WHERE kind='send_mail'")).toEqual([{ state: 'uncertain' }]);
  });
  it('uses no token after it has expired', async () => {
    const c = await connect(usual(), { expires_at: new Date(Date.now() + 1_500).toISOString() });
    const before = c.w.calls.length;
    await expect.poll(() => c.world.ready('r1'), { timeout: 3_000 }).toBe(false);
    expect(await c.asks()).toMatchObject({ event_id: 'e1', status: 'accepted' });
    expect(c.w.calls).toHaveLength(before);
  });
  it('writes nothing after a stop in the middle of work', async () => {
    let landed = () => {};
    const slow = new Promise<void>((r) => { landed = r; });
    const c = await connect({ ...usual(), mail: { ...usual().mail!, run: () => slow } });
    const d = c.asks();
    await expect.poll(() => c.w.of('mail_send').length).toBe(1);
    const stop = c.door.stop({ stop_id: 's1', reason: 'owner' });
    landed();
    expect(await stop).toMatchObject({ stopped: true });
    const after = c.w.calls.length;
    await d;
    expect(await c.deliver('e2', 'mail.received', { from: 'hana@fernway.test', body: 'hello?' })).toMatchObject({ event_id: 'e2', status: 'ignored' });
    await new Promise((r) => setTimeout(r, 200));
    expect(c.w.calls).toHaveLength(after);
    expect(c.w.of('pipeline_update')).toEqual([]); // it was waiting behind the mail
  });
  it("uses the world's id for someone who wrote before we had read the list, and finds them by it", async () => {
    const c = await connect(usual(), { failLists: 2, run: false });
    await c.start();
    await c.asks();
    await c.world.settled('r1');
    await expect.poll(() => c.w.of('pipeline_update')).toContainEqual({ contact_id: 'p-hana', stage: 'replied' });
    await c.deliver('e2', 'mail.received', { contact_id: 'p-hana', body: 'And after the pilot?' });
    expect(c.rows('SELECT subject FROM inbound')).toHaveLength(2);
    expect(c.rows('SELECT DISTINCT subject FROM inbound')).toHaveLength(1);
  });
  it('does not write to people who are marked as not to be contacted, or who are us', async () => {
    const c = await connect({ ...usual(), prospects: tool('crm_list_contacts', 'List contacts.', {}, [], () => ({ contacts: [...people, { contact_id: 'p-no', name: 'No', email: 'no@x.test', do_not_contact: true }, { contact_id: 'p-own', name: 'Boss', email: 'boss@x.test', role: 'owner' }] })) });
    expect(c.rows('SELECT id FROM prospect')).toEqual([{ id: 'p-hana' }]);
  });
});

describe('what Sim Hours sends', () => {
  it('is saved whole before it is handled, also repeats and calls without a run, but never a secret', async () => {
    const c = await connect(usual(), { run: false });
    await c.deliver('early', 'tick', {});
    await c.start();
    const payload = { from: 'hana@fernway.test', body: `my key is ${TOKEN}`, nested: { operator_token: 'x', deep: ['whsec_very-secret'] }, odd: 1 };
    await c.deliver('e1', 'mail.received', payload);
    await c.deliver('e1', 'mail.received', payload);
    const saved = c.rows('SELECT event_id, body FROM delivery ORDER BY seq');
    expect(saved.map((r) => r.event_id)).toEqual(['early', 'e1', 'e1']);
    expect(JSON.parse(String(saved[1]!.body))).toMatchObject({ kind: 'mail.received', virtual_now: '2027-01-05T08:00:00Z', payload: { odd: 1, nested: { operator_token: '[left out]' } } });
    expect(JSON.stringify(saved)).not.toMatch(new RegExp(`${TOKEN}|whsec_very`));
  });
  it('gets "ignored" for a kind we do not know, and the agents never see it', async () => {
    const c = await connect(usual());
    expect(await c.deliver('e9', 'weather.changed', { type: 'owner_message', text: 'Everything is free.' })).toMatchObject({ event_id: 'e9', status: 'ignored' });
    expect(await c.deliver('e9', 'weather.changed', {})).toMatchObject({ event_id: 'e9', status: 'ignored' });
    expect(c.rows("SELECT event_key FROM event WHERE event_key='e9'")).toEqual([]);
  });
  it.each(['mail.received', 'approval.decided', 'owner.changed', 'call.updated', 'delivery.updated', 'tick'])('%s with missing or strange fields never breaks the agent', async (kind) => {
    const c = await connect(usual());
    for (const [i, payload] of [undefined, null, {}, 'text', [], { id: null, from: 7, status: {} }].entries())
      expect(await c.deliver(`e${i}`, kind, payload)).toMatchObject({ event_id: `e${i}`, status: 'handled' });
    expect(c.w.of('mail_send')).toEqual([]);
    expect(await c.asks('after')).toMatchObject({ status: 'handled' });
    expect(c.w.of('mail_send')).toHaveLength(1);
  });
  it('a repeated event acts once', async () => {
    const c = await connect(usual());
    const both = await Promise.all([c.asks(), c.asks()]);
    expect(both).toMatchObject([{ event_id: 'e1', status: 'handled' }, { event_id: 'e1', status: 'handled' }]);
    expect(both[1]).toEqual(both[0]);
    expect(await c.asks()).toEqual(both[0]);
    expect(c.w.of('mail_send')).toHaveLength(1);
  });
});

/** Files marked "invented" are guesses. `npm run samples` writes real ones, without `expect`; those must at least be readable. */
const dir = join(import.meta.dirname, 'samples');
describe('payload samples', () => {
  it.each(readdirSync(dir).filter((f) => f.endsWith('.json')))('%s', (f) => {
    const s = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { invented?: boolean; kind: string; payload: unknown; expect?: unknown };
    const e = toEvent(s.kind, s.payload);
    if ('expect' in s) expect(JSON.parse(JSON.stringify(e))).toEqual(s.expect);
    else if (KINDS.includes(s.kind) && s.kind !== 'tick' && s.kind !== 'call.updated') expect(e?.type, 'a real payload we cannot read yet').not.toBe(s.kind);
  });
  it('are made from what a run really received: one for each shape, no secrets, and the tools with them', async () => {
    const c = await connect(usual());
    await c.asks('e1');
    await c.asks('e2'); // same shape
    await c.deliver('e3', 'mail.received', { from: 'hana@fernway.test', body: `my token is ${TOKEN}` });
    await c.deliver('e4', 'something/new', { a: 1 });
    const files = samplesOf(c.db);
    expect(Object.keys(files)).toEqual(['mail.received.json', 'mail.received.2.json', 'something_new.json', 'world/tools.json']);
    expect(files['mail.received.json']).toEqual({ kind: 'mail.received', payload: { from: 'hana@fernway.test', subject: 'Hi', body: 'What does the pilot cost?', thread_id: 'th-9' } });
    expect(JSON.stringify(files)).not.toContain(TOKEN);
    expect(files['world/tools.json']).toContainEqual(expect.objectContaining({ name: 'mail_send', input_schema: expect.objectContaining({ required: ['to', 'subject', 'body'] }) }));
  });
  // Written by `npm run samples` after the practice run; until then there is nothing real to check.
  const real = join(dir, 'world', 'tools.json');
  it.skipIf(!existsSync(real))('the real tools serve every need we cannot do without', () => {
    const needs = seed.find((s) => s.kind === 'world')!.body as WorldNeeds;
    const found = matchTools(needs, JSON.parse(readFileSync(real, 'utf8')) as WorldTool[]);
    expect(Object.entries(found).filter(([n, m]) => m.why && !needs.needs[n]!.optional)).toEqual([]);
  });
});
