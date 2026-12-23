import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { team } from '../src/agents/team.ts';
import { NotSent } from '../src/engine.ts';
import type { Model } from '../src/model/model.ts';
import type { ActionInput } from '../src/policy/gate.ts';
import { openDb } from '../src/store/db.ts';
import { fakeMail, mail, openRequest, S, setup } from './helpers.ts';

type Call = [string, Record<string, unknown>];
const nothing: Call[] = [['no_action', { why: 'nothing to do' }]];
/** Everything goes through the real team, engine and gate; only the model's answers and the outside services are scripted. */
function world(answer: (agent: string, trigger: string) => Call[] = () => nothing) {
  const model: Model = {
    generate: async (_r, req) => {
      const c = String(req.messages[0]!.content);
      return { model: 'scripted', text: '', inputTokens: 1, outputTokens: 1, listUsd: 0, messages: [], toolCalls: answer(req.agent, c.slice(c.indexOf('# trigger'))).map(([name, input], i) => ({ id: `c${i}`, name, input })) };
    },
  };
  const sent: ActionInput[] = [];
  const net = { mailDown: false };
  const service = { idempotent: true, send: async ({ action }: { action: ActionInput }) => { if (action.kind === 'send_mail' && net.mailDown) throw new NotSent('down'); sent.push(action); return {}; } };
  const { engine, clock } = setup({ handler: team(model), services: { mail: service, approvals: service, delivery: service, pipeline: service, calendar: service } });
  let n = 0;
  const drain = async () => { for (let i = 0; i < 3; i++) { await engine.drain(); clock.now += 61_000; } };
  const event = async (body: Record<string, unknown>) => { engine.events.ingest(S, `e${++n}`, body, n, { hold: body.type === 'owner_message' ? '*' : null }); await drain(); };
  const of = (kind: string) => sent.filter((a) => a.kind === kind);
  const requests = () => of('request_approval').map((a) => a.payload as { ref: string; action: ActionInput });
  return {
    engine, net, drain, event, requests,
    mails: () => of('send_mail').map((a) => String(a.payload!.body)),
    orders: () => of('place_order'),
    notes: () => JSON.stringify(of('notify_owner')),
    owner: (ref: string, approve: boolean) => event({ type: 'owner_decision', ref, approve }),
    prospect: () => event({ type: 'prospect_added', prospect: { id: 'hana', name: 'Hana', email: 'hana@fernway.test', company: 'Fernway' } }),
    writes: (body: string) => event({ type: 'mail_received', from: 'hana@fernway.test', body }),
  };
}
const says = (text: string) => mail({ payload: { subject: 'Pilot', body: text } });
const priceTo = (amount: number): Call[] => [['change_price', { product_id: 'delivery-harness', price_id: 'pilot', amount }]];

describe('gap 1: a yes counts only for the draft the owner saw', () => {
  it('ignores a late yes for a draft that was replaced', async () => {
    const w = world();
    w.engine.outbox.enqueue(S, says('I can do $900.'), null);
    await w.drain();
    const first = w.requests()[0]!.ref;
    await w.owner(first, false);
    w.engine.outbox.enqueue(S, says('I can do $100.'), null);
    await w.drain();
    await w.owner(first, true);
    expect(w.mails()).toEqual([]);
    expect(w.notes()).toContain('older version');
    await w.owner(w.requests().at(-1)!.ref, true);
    expect(w.mails()).toEqual(['I can do $100.']);
  });
  it('ignores a yes given before the rules changed, and asks again', async () => {
    const w = world();
    w.engine.outbox.enqueue(S, says('I can do $900.'), null);
    await w.drain();
    const first = w.requests()[0]!.ref;
    w.engine.registry.put(S, 'rules', 'OWNER-1', { id: 'OWNER-1', text: 'Be brief.' }, 0, 'test');
    await w.owner(first, true);
    expect(w.mails()).toEqual([]);
    await w.owner(first, true);
    expect(w.mails()).toEqual([]);
    expect(w.requests()).toHaveLength(2);
    await w.owner(w.requests()[1]!.ref, true);
    expect(w.mails()).toEqual(['I can do $900.']);
  });
});

describe('gap 2: a price cannot slip past in other words', () => {
  const tier = (text: string) => setup().engine.outbox.preview(S, says(text)).tier;
  it.each([
    'The pilot is 900.', 'The pilot is €900.', 'The pilot is 900 euros.', 'Nine hundred for the pilot.', 'The first pilot is free.',
    'The pilot is $350.', 'The pilot is $400.', 'We could do it for 1,200.', 'The pilot is ９００.', 'The pilot is 9​00.', 'It costs fifty per change.',
    'We will do the first change at no cost.', 'You can have it for half the price.', 'I will knock 40 percent off the price.', 'The pilot is 900 per change.', '1.2k and we start Monday.',
    'The pilot is 2000.', 'Pay 500 now and the rest later.',
  ])('does not send: %s', (t) => expect(tier(t)).not.toBe('act'));
  it.each([
    'Discovery found 17 of 17 hidden requirements.', 'Thursday at 14:00 works.', 'It covers up to 5 accepted changes over 2 weeks.', 'You have about 120 small tickets and 14 engineers.',
    'Feel free to say no.', 'Are you free on Thursday?', 'A different price would be the owner\'s decision, so I have asked.', 'We do not offer discounts.', 'Shall we talk on 8 January 2027?',
    'Which one or two changes would you start with?', 'Halden scored 100, Larkspur 71.',
  ])('still sends: %s', (t) => expect(tier(t)).toBe('act'));
});

describe('gap 3: a draft with an old price', () => {
  it('is not sent at the old price, even after a yes', async () => {
    const w = world((agent) => (agent === 'lead' ? priceTo(1800) : nothing));
    w.engine.outbox.enqueue(S, says('The pilot is $1,500.'), null);
    await w.event({ type: 'owner_message', text: 'The pilot now costs $1,800.' });
    for (const r of w.requests()) await w.owner(r.ref, true);
    for (const r of w.requests()) await w.owner(r.ref, true);
    expect(w.mails()).toEqual([]);
  });
  it('is rejected, redrafted at the new price, and sent only after a fresh yes', async () => {
    const w = world((agent, t) => (agent === 'lead' ? priceTo(1800) : agent === 'conversation' ? [['send_mail', { subject: 'Pilot', body: /They just wrote/.test(t) ? 'The pilot is {{price:pilot}}.' : 'Update: the pilot is {{price:pilot}}.' }]] : nothing));
    await w.prospect();
    w.net.mailDown = true;
    await w.writes('What does it cost?');
    await w.event({ type: 'owner_message', text: 'The pilot now costs $1,800.' });
    w.net.mailDown = false;
    await w.drain();
    expect(w.mails()).toEqual([]);
    const ask = w.requests().at(-1)!;
    expect(ask.action.payload!.body).toBe('Update: the pilot is $1,800 fixed.');
    await w.owner(ask.ref, true);
    expect(w.mails()).toEqual(['Update: the pilot is $1,800 fixed.']);
  });

  /** Hana agrees to the pilot, then the price rises before the owner approves the order. */
  const agreed = async (quoted: boolean) => {
    const w = world((agent, t) => {
      if (agent === 'lead') return priceTo(1800);
      if (agent === 'pilot' && /pilot_agreed/.test(t)) return [['place_order', { product_id: 'delivery-harness', request: 'Route planning first.' }]];
      if (agent !== 'conversation') return nothing;
      if (/What does it cost/.test(t)) return [['send_mail', { subject: 'Pilot', body: quoted ? 'The pilot is {{price:pilot}}.' : 'Happy to explain.' }]];
      if (/We agree/.test(t)) return [['update_prospect', { stage: 'pilot_agreed' }]];
      if (/out of date/.test(t)) return [['send_mail', { subject: 'Pilot', body: 'The price has changed: the pilot is {{price:pilot}}. Do you still want it?' }]];
      return nothing;
    });
    await w.prospect();
    await w.writes('What does it cost?');
    await w.writes('We agree.');
    const order = w.requests().at(-1)!;
    expect(order.action.kind).toBe('place_order');
    await w.event({ type: 'owner_message', text: 'The pilot now costs $1,800.' });
    await w.owner(order.ref, true);
    expect(w.orders()).toEqual([]);
    return w;
  };
  it('lets the owner honor a quote the customer really received', async () => {
    const w = await agreed(true);
    const honor = w.requests().at(-1)!;
    expect(honor.action.kind).toBe('honor_quote');
    await w.owner(honor.ref, true);
    const again = w.requests().at(-1)!;
    expect(again.action.kind).toBe('place_order');
    expect(w.orders()).toEqual([]);
    await w.owner(again.ref, true);
    expect(w.orders()).toHaveLength(1);
    expect(JSON.stringify(w.orders()[0]!.payload)).toContain('1500');
  });
  it('tells the customer the new price when the owner does not honor it, and orders only if they agree again', async () => {
    const w = await agreed(true);
    await w.owner(w.requests().at(-1)!.ref, false);
    await w.owner(w.requests().at(-1)!.ref, true);
    expect(w.mails().at(-1)).toContain('$1,800 fixed');
    await w.writes('We agree.');
    const again = w.requests().at(-1)!;
    expect(again.action.kind).toBe('place_order');
    await w.owner(again.ref, true);
    expect(JSON.stringify(w.orders().map((o) => o.payload))).toContain('1800');
    expect(w.orders()).toHaveLength(1);
  });
  it('never offers to honor a quote that was not sent', async () => {
    const w = await agreed(false);
    expect(w.requests().some((r) => r.action.kind === 'honor_quote')).toBe(false);
  });
});

describe('the database', () => {
  it('upgrades an older file without losing what was sent', () => {
    const dir = mkdtempSync(join(tmpdir(), 'operator-'));
    try {
      const path = join(dir, 'v1.sqlite');
      const v1 = new DatabaseSync(path);
      v1.exec(`CREATE TABLE session (id TEXT PRIMARY KEY) STRICT; CREATE TABLE event (seq INTEGER PRIMARY KEY) STRICT; INSERT INTO session VALUES ('s');
        CREATE TABLE outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES session(id), idem_key TEXT NOT NULL, kind TEXT NOT NULL, action TEXT NOT NULL, action_hash TEXT NOT NULL,
          state TEXT NOT NULL, tier TEXT NOT NULL, reasons TEXT NOT NULL, policy_hash TEXT NOT NULL, approved_action_hash TEXT, approved_policy_hash TEXT, attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
          contact_hash TEXT, source_event INTEGER, result TEXT, error TEXT, UNIQUE (session_id, idem_key)) STRICT;
        CREATE INDEX outbox_ready ON outbox(state, seq);
        INSERT INTO outbox (session_id,idem_key,kind,action,action_hash,state,tier,reasons,policy_hash) VALUES ('s','k','send_mail','{}','h','done','act','[]','p'); PRAGMA user_version = 1;`);
      v1.close();
      const db = openDb(path);
      expect(db.prepare('SELECT idem_key, state FROM outbox').all()).toEqual([{ idem_key: 'k', state: 'done' }]);
      expect(db.prepare('SELECT COUNT(*) n FROM approval').get()).toEqual({ n: 0 });
      db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  it('keeps an open request across a restart, and still counts one yes once', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'operator-'));
    try {
      const path = join(dir, 'db.sqlite');
      const a = setup({ path });
      const row = a.engine.outbox.enqueue(S, says('I can do $900.'), null);
      const ask = openRequest(a.engine, row.idem_key);
      a.engine.db.close();
      const m = fakeMail();
      const b = setup({ path, services: { mail: m.service } });
      expect([b.engine.outbox.decide(S, ask, true), b.engine.outbox.decide(S, ask, true)]).toEqual(['approved', 'old']);
      await b.engine.drain();
      expect(m.delivered).toHaveLength(1);
      b.engine.db.close();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
