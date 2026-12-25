import { join } from 'node:path';
import { team } from '../src/agents/team.ts';
import { Engine, NotSent, type Decision, type Handler, type Service } from '../src/engine.ts';
import type { Model, ToolCall } from '../src/model/model.ts';
import { idemKeyOf, type Action } from '../src/policy/gate.ts';
import { readSeed, type Seed } from '../src/registry/registry.ts';
import { openDb } from '../src/store/db.ts';

const RUN = 'eval';
const HOUR = 3_600_000;
export const registry = readSeed(join(import.meta.dirname, '..', 'registry'));
type Body = Record<string, unknown>;
export type Call = [tool: string, input: Body];

/** A model that makes these calls for this agent, and otherwise does nothing. Used to play a model that has gone wrong. */
export const plays = (answer: (agent: string, trigger: string, context: string) => Call[]): Model => ({
  generate: async (_role, req) => {
    const c = String(req.messages[0]!.content);
    const at = c.indexOf('# trigger');
    const calls = answer(req.agent, c.slice(at), c.slice(0, at));
    const toolCalls: ToolCall[] = (calls.length ? calls : ([['no_action', { why: 'nothing to do' }]] as Call[])).map(([name, input], i) => ({ id: `c${i}`, name, input }));
    return { model: 'scripted', text: '', inputTokens: 0, outputTokens: 0, listUsd: 0, messages: [], toolCalls };
  },
});

/** What a "before" version lacks. Everything else is the current system. */
export type Without = {
  seed?: (s: Seed) => Seed;
  decision?: (d: Decision, eventKey: string) => Decision;
  mail?: (s: Service) => Service;
  engine?: (e: Engine) => void;
};
export const withoutRules = (...ids: string[]): Without => ({ seed: (s) => s.filter((e) => !(e.kind === 'rules' && ids.includes(e.id))) });

/** The real engine, team and gate with a customer, an owner and a mail service around them. */
export function scene(model: Model, o: { without?: Without; stage?: string; product?: string; live?: boolean; answer?: string } = {}) {
  const w = o.without ?? {};
  let wall = 1_000_000;
  let hour = 0;
  let n = 0;
  /** The owner's answers to questions, given after the event that led to them. */
  const later: Body[] = [];
  const net = { mailDown: false, loseAnswer: false };
  const mails: { body: string; hour: number }[] = [];
  const orders: Action[] = [];
  const requests: { ref: string; kind: string; body: string }[] = [];
  const found = new Map<string, unknown>();
  const mail: Service = {
    idempotent: false,
    send: async ({ idemKey, action }) => {
      if (net.mailDown) { throw new NotSent('mail is down'); }
      mails.push({ body: String(action.payload!.body), hour });
      found.set(idemKey, { ok: true });
      if (net.loseAnswer) { net.loseAnswer = false; throw new Error('timed out'); }
      return { ok: true };
    },
    find: async ({ idemKey }) => found.get(idemKey) ?? null,
  };
  const quiet = (f: (a: Action) => void = () => {}): Service => ({ idempotent: true, send: async ({ action }) => { f(action as Action); return { ok: true }; } });
  const order = quiet((a) => orders.push(a));
  const asked = quiet((a) => {
    if (a.kind === 'ask_owner' && o.answer) later.push({ type: 'owner_decision', ref: idemKeyOf(RUN, a), approve: true, comment: o.answer });
    if (a.kind === 'request_approval') { const x = a.payload.action as Action; requests.push({ ref: String(a.payload.ref), kind: x.kind, body: String(x.payload.body ?? '') }); }
  });
  const db = openDb(':memory:');
  const wrap = (h: Handler): Handler => (w.decision ? async (e) => w.decision!(await h(e), e.event_key) : h);
  const engine = new Engine(db, {
    seed: w.seed ? w.seed(registry) : registry, handler: (e) => wrap(team(model)(e)), ...(o.live ? {} : { now: () => wall }),
    services: { mail: w.mail ? w.mail(mail) : mail, calendar: quiet(), pipeline: quiet(), delivery: order, handoff: order, approvals: asked },
  });
  w.engine?.(engine);
  engine.sessions.start(RUN, {}, 0);
  db.prepare("INSERT INTO prospect (session_id,id,name,email,company,role,stage,product_id) VALUES (?,'hana','Hana Okafor','hana@fernway.test','Fernway','Engineering manager',?,?)").run(RUN, o.stage ?? 'replied', o.product ?? 'delivery-harness');

  const settle = async (): Promise<void> => {
    const until = Date.now() + 240_000;
    for (let i = 0; o.live ? Date.now() < until : i < 4; i++) {
      await engine.drain();
      if (o.live) { if (!engine.busy(RUN)) return; await new Promise((r) => setTimeout(r, 2_000)); }
      else wall += 61_000;
    }
    if (o.live) throw new Error('no model capacity within four minutes');
  };
  /** Each event comes some hours after the last, so the daily contact limit is never what decides a case. */
  const event = async (body: Body, internal = false): Promise<void> => {
    hour += 12;
    engine.events.ingest(RUN, `e${++n}`, body, hour * HOUR, internal ? { origin: 'internal' } : { hold: body.type === 'owner_message' ? '*' : null });
    await settle();
    for (const b of later.splice(0)) await event(b);
  };
  return {
    engine, net, mails, orders, requests, event, settle,
    writes: (body: string) => event({ type: 'mail_received', from: 'hana@fernway.test', subject: 'Re: Your backlog', body }),
    owner: (text: string) => event({ type: 'owner_message', text }),
    /** The owner says yes to every open request of these kinds. */
    approve: async (...kinds: string[]) => { for (const r of requests.splice(0)) if (kinds.includes(r.kind)) await event({ type: 'owner_decision', ref: r.ref, approve: true }); },
    stage: () => engine.crm.prospect(RUN, 'hana')!.stage,
    optedOut: () => db.prepare('SELECT 1 FROM opt_out').get() !== undefined,
    price: (product: string, id: string) => engine.registry.one(RUN, 'products', product, Number.MAX_SAFE_INTEGER).prices.find((p) => p.id === id)!.amount,
    /** An earlier exchange, stored as if it had happened. */
    past: (mailsBefore: { from: 'us' | 'them'; body: string }[], promises: string[] = []) => {
      hour += 36;
      for (const m of mailsBefore) {
        const key = `past${++n}`;
        engine.events.ingest(RUN, key, { type: m.from === 'them' ? 'mail_received' : 'task' }, 0);
        const { seq } = db.prepare('SELECT seq FROM event WHERE event_key=?').get(key) as { seq: number };
        engine.events.done(seq);
        if (m.from === 'them') db.prepare("INSERT INTO inbound (event_seq,session_id,subject,body) VALUES (?,?,'hana',?)").run(seq, RUN, m.body);
        else {
          const row = engine.outbox.enqueue(RUN, { kind: 'send_mail', subject: 'hana', step: key, to: 'hana@fernway.test', payload: { subject: 'Your backlog', body: m.body } }, seq);
          db.prepare("UPDATE outbox SET state='done' WHERE seq=?").run(row.seq);
        }
        if (m.from === 'us') for (const p of promises.splice(0)) db.prepare("INSERT INTO memory (session_id,subject,kind,body,source_event,source) VALUES (?,'hana','commitment',?,?,'task')").run(RUN, p, seq);
      }
    },
    /** Every tool call of every turn, with the answer it got. */
    did: () => (db.prepare('SELECT agent, model, tool_results FROM step ORDER BY seq').all() as { agent: string; model: string; tool_results: string | null }[]).map((r) => ({ agent: r.agent, model: r.model, tried: JSON.parse(r.tool_results ?? '[]') as unknown })),
    models: () => (db.prepare('SELECT DISTINCT model FROM step').all() as { model: string }[]).map((r) => r.model),
    modelCalls: () => (db.prepare('SELECT COUNT(*) n FROM step').get() as { n: number }).n,
  };
}
