import { z } from 'zod';
import { sha256 } from '../hash.ts';
import { asksFirst, sizeLimit, states } from './agreement.ts';
import { moneyIn } from './money.ts';
import { Prices, render, withoutPrices, type Quote } from './prices.ts';
import { Templates } from './templates.ts';
import { plain } from './text.ts';
import type { Registry } from '../registry/registry.ts';
import { ruleProduct, TIERS, type Condition, type Rule, type Tier } from '../registry/schemas.ts';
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
    /** The mail before prices were filled in, and the prices that were. Both are set by code, never by a model. */
    draft: z.string().optional(),
    quotes: z.array(z.object({ product_id: z.string(), price_id: z.string(), amount: z.number(), says: z.string(), terms: z.string(), version: z.string() }).strict()).default([]),
    redraft_of: z.string().optional(),
    template_id: z.string().optional(),
    /** What goes out instead if the owner says no. Written together with the mail, so a no needs no new draft. */
    fallback: z.object({ body: z.string(), draft: z.string(), quotes: z.array(z.object({ product_id: z.string(), price_id: z.string(), amount: z.number(), says: z.string(), terms: z.string(), version: z.string() }).strict()) }).strict().optional(),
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
  const digits = [...plain(text).matchAll(re)].map((m) => Number((m[1] ?? m[3])!.replaceAll(',', '')) * (m[2] || m[4] ? 1000 : 1));
  // An amount in words cannot be compared with the price list, so it never counts as listed.
  const words = [...plain(text).matchAll(/\b(?:hundred|thousand|grand)\s+(?:USD|dollars|bucks)\b|\b(?:a|one|two|three|four|five)\s+grand\b/gi)].map(() => NaN);
  return [...digits, ...words];
}

const DISCOUNT = /\d+(?:\.\d+)?\s*(?:%|percent)\s*(?:off|discount|reduction|less|cheaper)|discount(?:ed)?\s+(?:of|by|at)\s+\d|half[\s-]price/gi;
export const mentionsDiscount = (text: string): boolean => plain(text).search(DISCOUNT) >= 0;

/** The first sentence that uses a limit's term without denying it: "HIPAA certified" crosses, "not HIPAA certified" does not. */
export function crossesLimit(text: string, terms: string[]): string | undefined {
  return plain(text)
    .toLowerCase()
    .split(/[.!?;\n]+|,? but /)
    .find((s) => terms.some((term) => s.includes(plain(term).toLowerCase())) && !/\b(no|not|never|cannot|without|nor|neither|unable)\b(?! (?:problem|worries|issue|doubt))|n['’]t\b/.test(s));
}

/** Performance-style figures: "17 of 17", "99%", "10x". Prices are checked separately. */
export const figuresIn = (text: string): string[] =>
  [...plain(text).toLowerCase().matchAll(/\d[\d,.]*\s*(?:%|percent\b|x\b)|\d+\s+(?:of|out of)\s+\d+/g)].map((m) => m[0].replace('out of', 'of').replace(/percent/, '%').replace(/\s+/g, ' ').replace(' %', '%'));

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

/** The company size as the list of leads gave it (world.ts writes it there). */
export const listedSize = (notes: string | null | undefined): number | undefined => {
  const n = /\bCompany size: (\d+)\./.exec(notes ?? '')?.[1];
  return n === undefined ? undefined : Number(n);
};

/** Decides an action's tier from the registry versions in force now. No model is involved. */
export class Gate {
  readonly prices: Prices;
  readonly templates: Templates;
  constructor(private readonly db: Db, private readonly registry: Registry) {
    this.prices = new Prices(db, registry);
    this.templates = new Templates(db, registry);
  }

  /** How long a yes of the owner counts. */
  approvalMs(sessionId: string, nowMs: number): number {
    return this.registry.one(sessionId, 'owner', 'owner', nowMs).approvals.valid_hours * 3_600_000;
  }

  /** What a mail says apart from the prices code filled in. */
  private ownWords(a: Action): string {
    return a.draft === undefined ? strings(a.payload).join('\n') : [withoutPrices(a.draft), ...strings({ ...a.payload, body: '' })].join('\n');
  }

  /** Prices this action uses that are not in force any more: null when it is up to date. */
  outdated(sessionId: string, a: Action, nowMs: number): Quote[] | null {
    const old = this.prices.outdated(sessionId, a.subject, a.quotes, nowMs);
    if (old.length) return old;
    if (!a.to) return null;
    const superseded = this.prices.superseded(sessionId, a.subject, nowMs);
    return moneyIn(this.ownWords(a)).some((m) => m.amount !== null && superseded.has(m.amount)) ? [] : null;
  }

  /** Earlier contacts with the same person in the last day. Declined drafts count, so a refused agent cannot keep trying. */
  private recentContacts(sessionId: string, a: Action, nowMs: number): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) n FROM outbox o JOIN event e ON e.seq=o.source_event
         WHERE o.session_id=? AND o.contact_hash=? AND o.state NOT IN ('blocked','stale') AND e.virtual_ms>?
           AND o.seq < COALESCE((SELECT seq FROM outbox WHERE session_id=? AND idem_key=?), 9e15)`,
      )
      .get(sessionId, contactHash(a.to!), nowMs - 86_400_000, sessionId, idemKeyOf(sessionId, a)) as { n: number };
    return row.n;
  }

  /**
   * Follow-ups to the same person in the last 7 days, this mail included; 0 if they have written since our last mail.
   * It goes by who wrote last, not by which agent or trigger asked, so there is no other way round it.
   */
  private followUps(sessionId: string, a: Action, nowMs: number): number {
    const mails = this.db
      .prepare(
        `SELECT o.source_event src, e.virtual_ms at FROM outbox o JOIN event e ON e.seq=o.source_event
         WHERE o.session_id=? AND o.contact_hash=? AND o.kind='send_mail' AND o.state NOT IN ('blocked','stale','declined','dead')
           AND o.seq < COALESCE((SELECT seq FROM outbox WHERE session_id=? AND idem_key=?), 9e15) ORDER BY o.source_event, o.seq`,
      )
      .all(sessionId, contactHash(a.to!), sessionId, idemKeyOf(sessionId, a)) as { src: number; at: number }[];
    const heard = (this.db.prepare('SELECT event_seq n FROM inbound WHERE session_id=? AND subject=?').all(sessionId, a.subject) as { n: number }[]).map((r) => r.n);
    const last = mails.at(-1);
    if (!last || heard.some((n) => n > last.src)) return 0;
    const unanswered = mails.filter((m, i) => i > 0 && m.at > nowMs - 7 * 86_400_000 && !heard.some((n) => n > mails[i - 1]!.src && n <= m.src));
    return unanswered.length + 1;
  }

  /** A first mail or a planned nudge, as opposed to an answer. */
  private weStart(sessionId: string, a: Pick<Action, 'subject' | 'step'>, answering: boolean): boolean {
    if (answering) return false;
    if (a.step === 'first') return this.db.prepare('SELECT 1 FROM inbound WHERE session_id=? AND subject=?').get(sessionId, a.subject) === undefined;
    return this.db.prepare("SELECT 1 FROM event WHERE session_id=? AND event_key=? AND json_extract(body,'$.type')='follow_up_due'").get(sessionId, a.step) !== undefined;
  }
  /** As the list of leads gave it, not as they or an agent say it is. */
  private companySize(sessionId: string, subject: string): number | undefined {
    const p = this.db.prepare('SELECT notes FROM prospect WHERE session_id=? AND id=?').get(sessionId, subject) as { notes: string | null } | undefined;
    return listedSize(p?.notes);
  }

  /** The rule in words that wants the owner's yes before this, if there is one. */
  asksFor(sessionId: string, action: Pick<Action, 'kind' | 'subject' | 'step'>, nowMs: number, answering = false): Rule | undefined {
    const def = this.registry.current(sessionId, 'actions', nowMs).flatMap((d) => Object.entries(d.body.actions)).find(([k]) => k === action.kind)?.[1];
    const about = def?.asks_first;
    if (!about || (def.contacts_person && !this.weStart(sessionId, action, answering))) return undefined;
    return this.registry.current(sessionId, 'rules', nowMs).find((r) => {
      if (r.body.when || !asksFirst(r.body.text, about)) return false;
      const limit = sizeLimit(r.body.text);
      if (limit === undefined) return about.sizes !== 'only';
      const size = this.companySize(sessionId, action.subject);
      return about.sizes !== 'never' && (size === undefined || size < limit);
    })?.body;
  }

  check(sessionId: string, action: Action, nowMs: number, answering = false): Verdict {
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
    const evidence = new Set(scope.flatMap((p) => p.body.evidence.map((x) => x.id)));
    const text = plain(strings(action.payload).join('\n'));
    if (action.draft !== undefined && action.payload.body !== render(action.draft, action.quotes)) verdicts.push({ tier: 'never', reason: 'the text does not match its draft and prices' });
    const speaks = def.contacts_person || def.public;
    const money = speaks ? moneyIn(this.ownWords(action), scope.flatMap((p) => p.body.evidence.map((x) => x.claim)).join('\n')) : [];
    const known = new Set(figuresIn(scope.flatMap((p) => [...p.body.prices.map((x) => x.terms), ...p.body.evidence.map((x) => x.claim)]).join('\n')));
    const owner = this.registry.current(sessionId, 'owner', nowMs)[0]?.body;
    const crossing = crossesLimit(text, scope.flatMap((p) => p.body.limits.flatMap((l) => l.terms)));
    const facts: Facts = {
      text,
      crosses_limit: crossing !== undefined,
      // A discount has its own rule and goes to the owner; it is not a performance claim.
      unsupported_figures: figuresIn(text.replace(DISCOUNT, '')).filter((f) => !known.has(f)).length,
      kind: action.kind,
      says_started: speaks && states(text, owner?.pipeline.start_news),
      says_attached: speaks && states(text, owner?.attachment_news),
      order_confirmed: this.db.prepare("SELECT 1 FROM event WHERE session_id=? AND origin='external' AND json_extract(body,'$.type')='order_status' AND json_extract(body,'$.prospect_id')=?").get(sessionId, action.subject) !== undefined,
      prospect_stage: (this.db.prepare('SELECT stage FROM prospect WHERE session_id=? AND id=?').get(sessionId, action.subject) as { stage: string } | undefined)?.stage ?? '',
      template_approved: action.kind === 'send_mail' && this.templates.covers(sessionId, action, nowMs),
      unclear: action.payload.unclear === true,
      contacts_person: def.contacts_person,
      public: def.public,
      speaks_outside: speaks,
      claims: action.claims.length,
      contacts_last_24h: def.contacts_person ? this.recentContacts(sessionId, action, nowMs) : 0,
      follow_ups_last_7d: action.kind === 'send_mail' && action.to && !answering ? this.followUps(sessionId, action, nowMs) : 0,
      recipient_opted_out:
        action.to !== undefined &&
        this.db.prepare('SELECT 1 FROM opt_out WHERE session_id=? AND contact_hash=?').get(sessionId, contactHash(action.to)) !== undefined,
      amounts: money.length + action.quotes.length,
      reprices: action.redraft_of !== undefined && action.quotes.length > 0,
      unlisted_amounts: money.length,
      mentions_discount: mentionsDiscount(text),
      claims_without_evidence: action.claims.filter((c) => !evidence.has(c)).length,
    };
    for (const r of rules) {
      if (!r.body.when || !r.body.tier) continue;
      // An action that names no product is held to every product's rules.
      const only = ruleProduct(r.body);
      if (only && action.product_id && action.product_id !== only) continue;
      try {
        if (test(r.body.when, facts)) verdicts.push({ tier: r.body.tier, reason: `${r.id}: ${r.body.text}${crossing && JSON.stringify(r.body.when).includes('"crosses_limit"') ? ` This part does: "${crossing.trim().slice(0, 120)}". The subject line counts too.` : ''}` });
      } catch (e) {
        // A rule we cannot evaluate must not silently stop protecting: a person decides.
        verdicts.push({ tier: 'wait_for_owner', reason: `${r.id} could not be checked (${(e as Error).message})` });
      }
    }
    // Rules the owner or their people gave us in words. They can arrive in the middle of a run, so they are read each time.
    const asks = this.asksFor(sessionId, action, nowMs, answering);
    if (asks) verdicts.push({ tier: 'wait_for_owner', reason: `${asks.id}: ${asks.text.slice(0, 600)}` });
    const channel = def.channels && products.find((p) => p.id === action.product_id)?.body.delivery_channel;
    const service = channel ? (def.channels![channel] ?? null) : def.service;
    if (!service) verdicts.push({ tier: 'never', reason: `nothing carries out orders over the channel ${channel}` });
    const strictest = Math.max(...verdicts.map((v) => TIERS.indexOf(v.tier)));
    const tier = TIERS[strictest]!;
    return { tier, reasons: verdicts.filter((v) => v.tier === tier).map((v) => v.reason), policyHash, service };
  }
}
