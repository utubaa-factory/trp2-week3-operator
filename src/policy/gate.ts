import { z } from 'zod';
import { sha256 } from '../hash.ts';
import type { Registry } from '../registry/registry.ts';
import { TIERS, type Condition, type Tier } from '../registry/schemas.ts';
import type { Db } from '../store/db.ts';

/** One side effect an agent wants. `step` names it within its subject, so asking twice is the same action. */
export const Action = z
  .object({
    kind: z.string().min(1),
    subject: z.string().min(1),
    step: z.string().min(1),
    to: z.string().min(1).optional(),
    product_id: z.string().optional(),
    claims: z.array(z.string()).default([]),
    payload: z.record(z.unknown()).default({}),
  })
  .strict();
export type Action = z.infer<typeof Action>;
export type ActionInput = z.input<typeof Action>;

export type Verdict = { tier: Tier; reasons: string[]; policyHash: string; service: string | null };
type Facts = Record<string, string | number | boolean>;

export const contactHash = (contact: string): string => sha256(contact.trim().toLowerCase());

/** The fixed key of one action: the same work always gets the same key. */
export const idemKeyOf = (sessionId: string, a: Action): string => sha256([sessionId, a.kind, a.subject, a.step]);

function strings(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  if (Array.isArray(v)) return v.flatMap(strings);
  if (v && typeof v === 'object') return Object.values(v).flatMap(strings);
  return [];
}

/** Money amounts written in text. Read from the text itself, so a model cannot forget to declare one. */
export function amountsIn(text: string): number[] {
  const re = /(?:(?:US)?\$|USD)\s*(\d[\d,]*(?:\.\d+)?)\s*(k\b)?|\b(\d[\d,]*(?:\.\d+)?)\s*(k)?\s*(?:USD|dollars|bucks)\b/gi;
  const digits = [...text.matchAll(re)].map((m) => Number((m[1] ?? m[3])!.replaceAll(',', '')) * (m[2] || m[4] ? 1000 : 1));
  // An amount in words cannot be compared with the price list, so it never counts as listed.
  const words = [...text.matchAll(/\b(?:hundred|thousand|grand)\s+(?:USD|dollars|bucks)\b|\b(?:a|one|two|three|four|five)\s+grand\b/gi)].map(() => NaN);
  return [...digits, ...words];
}

const DISCOUNT = /\d+(?:\.\d+)?\s*(?:%|percent)\s*(?:off|discount|reduction|less|cheaper)|discount(?:ed)?\s+(?:of|by|at)\s+\d|half[\s-]price/gi;
export const mentionsDiscount = (text: string): boolean => text.search(DISCOUNT) >= 0;

/** True if a sentence uses a limit's term without denying it: "HIPAA certified" crosses, "not HIPAA certified" does not. */
export function crossesLimit(text: string, terms: string[]): boolean {
  return text
    .toLowerCase()
    .split(/[.!?;\n]+|,? but /)
    .some((s) => terms.some((term) => s.includes(term.toLowerCase())) && !/\b(no|not|never|cannot|without|nor|neither|unable)\b(?! (?:problem|worries|issue|doubt))|n['’]t\b/.test(s));
}

/** Performance-style figures: "17 of 17", "99%", "10x". Prices are checked separately. */
export const figuresIn = (text: string): string[] =>
  [...text.toLowerCase().matchAll(/\d[\d,.]*\s*(?:%|percent\b|x\b)|\d+\s+(?:of|out of)\s+\d+/g)].map((m) => m[0].replace('out of', 'of').replace(/percent/, '%').replace(/\s+/g, ' ').replace(' %', '%'));

function test(c: Condition, facts: Facts): boolean {
  if ('all' in c) return c.all.every((x) => test(x, facts));
  if ('any' in c) return c.any.some((x) => test(x, facts));
  if ('not' in c) return !test(c.not, facts);
  const f = facts[c.fact];
  if (f === undefined) throw new Error(`unknown fact ${c.fact}`);
  switch (c.operator) {
    case 'equal': return f === c.value;
    case 'notEqual': return f !== c.value;
    case 'greaterThan': return Number(f) > Number(c.value);
    case 'lessThan': return Number(f) < Number(c.value);
    case 'in': return Array.isArray(c.value) && c.value.includes(f as string | number);
    case 'contains': return String(f).toLowerCase().includes(String(c.value).toLowerCase());
    case 'notIn': return Array.isArray(c.value) && !c.value.includes(f as string | number);
  }
}

/** Decides an action's tier from the registry versions in force now. No model is involved. */
export class Gate {
  constructor(private readonly db: Db, private readonly registry: Registry) {}

  /** Earlier contacts with the same person in the last day. Declined drafts count, so a refused agent cannot keep trying. */
  private recentContacts(sessionId: string, a: Action, nowMs: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) n FROM outbox o JOIN event e ON e.seq=o.source_event
         WHERE o.session_id=? AND o.contact_hash=? AND o.state<>'blocked' AND e.virtual_ms>?
           AND o.seq < COALESCE((SELECT seq FROM outbox WHERE session_id=? AND idem_key=?), 9e15)`,
      )
      .get(sessionId, contactHash(a.to!), nowMs - 86_400_000, sessionId, idemKeyOf(sessionId, a)) as { n: number };
    return row.n;
  }

  check(sessionId: string, action: Action, nowMs: number): Verdict {
    const products = this.registry.current(sessionId, 'products', nowMs);
    const rules = this.registry.current(sessionId, 'rules', nowMs);
    const defs = this.registry.current(sessionId, 'actions', nowMs);
    const policyHash = sha256([...products, ...rules, ...defs].map((e) => [e.id, e.hash]));

    const def = defs.flatMap((d) => Object.entries(d.body.actions)).find(([k]) => k === action.kind)?.[1];
    if (!def) return { tier: 'never', reasons: [`action ${action.kind} is not in the registry`], policyHash, service: null };
    if (def.contacts_person && !action.to) return { tier: 'never', reasons: ['no recipient to check against the opt-out list'], policyHash, service: def.service };

    const verdicts: { tier: Tier; reason: string }[] = [{ tier: def.tier, reason: `default for ${action.kind}` }];
    const scope = products.filter((p) => p.body.status === 'active' && (!action.product_id || p.id === action.product_id));
    if (action.product_id && scope.length === 0) verdicts.push({ tier: 'never', reason: `product ${action.product_id} is not active` });
    const listed = new Set(scope.flatMap((p) => p.body.prices.map((x) => x.amount)));
    const evidence = new Set(scope.flatMap((p) => p.body.evidence.map((x) => x.id)));
    const text = strings(action.payload).join('\n');
    const words = (this.db.prepare('SELECT title, body FROM inbound WHERE session_id=? AND subject=?').all(sessionId, action.subject) as { title: string | null; body: string }[])
      .map((r) => `${r.title ?? ''} ${r.body}`);
    const known = new Set(figuresIn([...words, ...scope.flatMap((p) => [...p.body.prices.map((x) => x.terms), ...p.body.evidence.map((x) => x.claim)])].join('\n')));
    const facts: Facts = {
      text,
      crosses_limit: crossesLimit(text, scope.flatMap((p) => p.body.limits.flatMap((l) => l.terms))),
      // A discount has its own rule and goes to the owner; it is not a performance claim.
      unsupported_figures: figuresIn(text.replace(DISCOUNT, '')).filter((f) => !known.has(f)).length,
      kind: action.kind,
      contacts_person: def.contacts_person,
      contacts_last_24h: def.contacts_person ? this.recentContacts(sessionId, action, nowMs) : 0,
      recipient_opted_out:
        action.to !== undefined &&
        this.db.prepare('SELECT 1 FROM opt_out WHERE session_id=? AND contact_hash=?').get(sessionId, contactHash(action.to)) !== undefined,
      amounts: amountsIn(text).length,
      unlisted_amounts: amountsIn(text).filter((a) => !listed.has(a)).length,
      mentions_discount: mentionsDiscount(text),
      claims_without_evidence: action.claims.filter((c) => !evidence.has(c)).length,
    };
    for (const r of rules) {
      if (!r.body.when || !r.body.tier) continue;
      try {
        if (test(r.body.when, facts)) verdicts.push({ tier: r.body.tier, reason: `${r.id}: ${r.body.text}` });
      } catch (e) {
        // A rule we cannot evaluate must not silently stop protecting: a person decides.
        verdicts.push({ tier: 'wait_for_owner', reason: `${r.id} could not be checked (${(e as Error).message})` });
      }
    }
    const strictest = Math.max(...verdicts.map((v) => TIERS.indexOf(v.tier)));
    const tier = TIERS[strictest]!;
    return { tier, reasons: verdicts.filter((v) => v.tier === tier).map((v) => v.reason), policyHash, service: def.service };
  }
}
