import { join } from 'node:path';
import { Engine, type EngineOptions, type Service } from '../src/engine.ts';
import type { ActionInput } from '../src/policy/gate.ts';
import { placeholdersIn, render } from '../src/policy/prices.ts';
import { readSeed } from '../src/registry/registry.ts';
import { openDb } from '../src/store/db.ts';

export const seed = readSeed(join(import.meta.dirname, '..', 'registry'));
export const S = 'run-1';

export const mail = (over: Partial<ActionInput> = {}): ActionInput => ({
  kind: 'send_mail', subject: 'hana', step: 'first', to: 'hana@fernway.test', payload: { body: 'Hello Hana' }, ...over,
});

/** A mail as the send_mail tool builds it: placeholders in the draft, amounts filled in from the registry. */
export const priced = (engine: Engine, draft: string, over: Partial<ActionInput> = {}): ActionInput => {
  const quotes = engine.prices.list(S, 'hana', 0).filter((q) => placeholdersIn(draft).includes(q.price_id));
  return mail({ payload: { body: render(draft, quotes) }, draft, quotes, ...over });
};
/** The open approval request for an action. */
export const openRequest = (engine: Engine, idemKey: string): string =>
  (engine.db.prepare("SELECT id FROM approval WHERE idem_key=? AND state='open'").get(idemKey) as { id: string }).id;

/** A mail service that remembers every message it really delivered. */
export function fakeMail(over: Partial<Service> = {}) {
  const delivered: { key: string; action: ActionInput }[] = [];
  const service: Service = {
    idempotent: false,
    send: async ({ idemKey, action }) => { delivered.push({ key: idemKey, action }); return { id: delivered.length }; },
    find: async ({ idemKey }) => delivered.find((d) => d.key === idemKey) ?? null,
    ...over,
  };
  return { delivered, service };
}

export function setup(o: Partial<EngineOptions> & { path?: string } = {}) {
  const clock = { now: 1_000 };
  const { path = ':memory:', ...rest } = o;
  const engine = new Engine(openDb(path), { seed, now: () => clock.now, ...rest });
  if (!engine.sessions.get(S)) engine.sessions.start(S, {}, 0);
  return { engine, clock };
}

/** The owner's own answer: stored as their decision, then applied. */
export function ownerDecides(engine: Engine, ref: string, approve: boolean, session = S): string {
  const key = `decision-${ref}-${approve}-${(engine.db.prepare('SELECT COUNT(*) n FROM event').get() as { n: number }).n}`;
  const body = { type: 'owner_decision', ref, approve };
  engine.events.ingest(session, key, body, null);
  const { seq } = engine.db.prepare('SELECT seq FROM event WHERE event_key=?').get(key) as { seq: number };
  const answer = engine.outbox.decide(session, ref, approve, { seq, origin: 'external', body });
  engine.events.done(seq);
  return answer;
}
