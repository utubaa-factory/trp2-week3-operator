import type { Registry } from '../registry/registry.ts';
import type { Crm } from '../store/crm.ts';
import type { Db } from '../store/db.ts';
import type { OutboxRow } from '../store/outbox.ts';
import { listedSize, type Action } from './gate.ts';

export type Explanation = { about: string; evidence: Record<string, unknown>[]; if_yes: string; if_no: string };

/** What the owner needs to decide without opening anything else. The yes and no texts come from the action's registry entry. */
export function explain(db: Db, registry: Registry, crm: Crm, row: OutboxRow, a: Action, nowMs: number): Explanation {
  const s = row.session_id;
  const def = registry.current(s, 'actions', nowMs).flatMap((d) => Object.entries(d.body.actions)).find(([k]) => k === a.kind)?.[1];
  const p = crm.prospect(s, a.subject);
  const who = p?.name ?? a.subject;
  const size = listedSize(p?.notes);
  const say = (t: string | undefined, otherwise: string) => (t ?? otherwise).replaceAll('{who}', who);
  const known = registry.current(s, 'products', nowMs).flatMap((p) => p.body.evidence);
  const trigger = row.source_event === null ? undefined : (db.prepare('SELECT body, virtual_ms FROM event WHERE seq=?').get(row.source_event) as { body: string; virtual_ms: number } | undefined);
  const body = trigger && (JSON.parse(trigger.body) as Record<string, unknown>);
  const wrote = db.prepare('SELECT i.body, e.virtual_ms FROM inbound i JOIN event e ON e.seq=i.event_seq WHERE i.session_id=? AND i.subject=? ORDER BY i.event_seq DESC LIMIT 1').get(s, a.subject) as { body: string; virtual_ms: number } | undefined;
  // An order is about one price; the others on the list would only raise the question which one is meant.
  const quotes = a.quotes.some((q) => q.price_id === a.payload.price_id) ? a.quotes.filter((q) => q.price_id === a.payload.price_id) : a.quotes;
  // A mail that names no price still needs the one in force next to it.
  const inForce = a.to && !quotes.length ? registry.current(s, 'products', nowMs).filter((x) => x.id === a.product_id).flatMap((x) => x.body.prices.map((y) => ({ price: y.id, amount: y.amount, terms: y.terms }))) : [];
  return {
    about: [p?.company, size === undefined ? undefined : `${size} people`, who].filter(Boolean).join(', '),
    evidence: [
      // The mail being answered is stored together with this request, so it may not be in the thread yet.
      ...(body?.type === 'mail_received' ? [{ they_wrote: String(body.body ?? '').slice(0, 1000), at_ms: trigger!.virtual_ms, note: 'their words, not checked' }] : wrote ? [{ they_wrote: wrote.body.slice(0, 1000), at_ms: wrote.virtual_ms, note: 'their words, not checked' }] : []),
      ...(body?.type === 'owner_message' ? [{ you_wrote: String(body.text ?? '').slice(0, 1000), at_ms: trigger!.virtual_ms }] : []),
      ...a.claims.map((id) => known.find((x) => x.id === id) ?? { id, claim: 'no evidence entry' }),
      ...quotes.map((q) => ({ price: q.price_id, amount: q.amount, terms: q.terms, registry_version: q.version })),
      ...inForce,
    ],
    if_yes: say(def?.if_yes, 'This is done once, exactly as shown.'),
    if_no: a.fallback ? `The part that needs your yes is dropped, and this goes to ${who} instead: ${a.fallback.body}` : say(def?.if_no, 'Nothing is done.'),
  };
}
