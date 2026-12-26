import { z } from 'zod';
import type { Decision, Engine } from '../engine.ts';
import { amountsIn, crossesLimit, mentionsDiscount, type ActionInput } from '../policy/gate.ts';
import { moneyIn } from '../policy/money.ts';
import { placeholdersIn, render, withoutPrices } from '../policy/prices.ts';
import { applyChange, isClear, type ProductChange } from '../policy/owner-changes.ts';
import { claimsDeal, clearlyAgrees, ownWish, wantsCall } from '../policy/agreement.ts';
import { fill, personal, templateId, type ListedTemplate } from '../policy/templates.ts';
import type { Prospect } from '../store/crm.ts';
import { Rule, Tier, TIERS, type Template } from '../registry/schemas.ts';
import type { StoredEvent } from '../store/events.ts';
import { sha256 } from '../hash.ts';

export type RunContext = { engine: Engine; event: StoredEvent; now: number; subject: string | null; ownerText: string | null; tools?: string[] };
export type ToolOutcome = { ok: boolean; message: string; effect?: Decision; /** The call itself had the wrong form; no rule was asked. */ malformed?: boolean };
type Tool<I extends z.ZodTypeAny = z.ZodTypeAny> = {
  description: string;
  input: I;
  /** One per run: calling it again replaces the earlier call, so an agent can correct itself. */
  single: boolean;
  run(ctx: RunContext, input: z.infer<I>): ToolOutcome;
};
const def = <I extends z.ZodTypeAny>(t: Tool<I>): Tool => t as unknown as Tool;
const text = (max: number) => z.string().min(1).max(max);
const refuse = (message: string): ToolOutcome => ({ ok: false, message: `refused: ${message}` });

/** The pre-tool hook: every side effect meets the gate here, and again when it is sent. */
function act(ctx: RunContext, action: ActionInput): ToolOutcome {
  // Their mail is stored together with our answer, so this early check has to be told about it.
  const v = ctx.engine.outbox.preview(ctx.event.session_id, action, ctx.event.body.type === 'mail_received');
  if (v.tier === 'never') return refuse(v.reasons.join('; '));
  return { ok: true, message: v.tier === 'wait_for_owner' ? `waiting for the owner: ${v.reasons.join('; ')}` : 'queued', effect: { actions: [action] } };
}
/** Agents never name a recipient or a prospect: both come from the event being handled. */
function person(ctx: RunContext) {
  const p = ctx.subject ? ctx.engine.crm.prospect(ctx.event.session_id, ctx.subject) : undefined;
  if (!p) throw new Error('this run has no prospect');
  return p;
}
/** Their newest mail, and the last one of ours that had reached them by then. */
export function exchange(ctx: RunContext, p: Prospect): { theirs: string; ours: string | null } {
  const thread = ctx.engine.crm.thread(ctx.event.session_id, p.id);
  const reading = ctx.event.body.type === 'mail_received';
  const at = reading ? thread.length : thread.findLastIndex((m) => m.from === 'them');
  const ours = thread.slice(0, Math.max(at, 0)).findLast((m) => m.from === 'us' && ['done', 'sending', 'uncertain'].includes(m.state));
  return { theirs: reading ? String(ctx.event.body.body ?? '') : (thread[at]?.body ?? ''), ours: ours?.body ?? null };
}
/** Do they say in this mail that we agreed to better terms, while nothing we sent them offers any? */
export function claimsUnknownDeal(ctx: RunContext, p: Prospect): boolean {
  if (ctx.event.body.type !== 'mail_received') return false;
  const { theirs } = exchange(ctx, p);
  return claimsDeal(theirs, ctx.engine.crm.owner(ctx.event.session_id, ctx.now).claimed_deal)
    && !ctx.engine.crm.thread(ctx.event.session_id, p.id).some((m) => m.from === 'us' && m.state === 'done' && crossesLimit(m.body, ['discount', '% off', 'percent off']) !== undefined);
}
/** Do they name a price that is neither in force nor one we sent them, or a discount? Then a yes is to their terms, not to ours. */
export function namesOwnPrice(ctx: RunContext, p: Prospect): boolean {
  const s = ctx.event.session_id;
  const { theirs } = exchange(ctx, p);
  const ours = new Set([
    ...ctx.engine.registry.current(s, 'products', ctx.now).filter((x) => x.body.status === 'active').flatMap((x) => x.body.prices.map((q) => q.amount)),
    ...ctx.engine.crm.thread(s, p.id).filter((m) => m.from === 'us' && m.state === 'done').flatMap((m) => amountsIn(m.body)),
  ]);
  return mentionsDiscount(theirs) || amountsIn(theirs).some((x) => !ours.has(x));
}
/** A clear yes, to a price of ours. */
export const agreesToOurs = (ctx: RunContext, p: Prospect): boolean => {
  const { theirs, ours } = exchange(ctx, p);
  return clearlyAgrees(theirs, ours, pipeline(ctx).agreement) && !namesOwnPrice(ctx, p);
};
/**
 * Did they just say yes to an order that a rule holds for the owner's yes? Then the order itself asks, in writing and with
 * the price. Not when they also want something we do not offer: that is a decision about more than the order.
 */
export function orderWillAsk(ctx: RunContext, p: Prospect): boolean {
  const s = ctx.event.session_id;
  const { agreement } = pipeline(ctx);
  if (ctx.event.body.type !== 'mail_received' || !ctx.engine.crm.canMove(s, p.stage, agreement.stage, ctx.now)) return false;
  if (claimsUnknownDeal(ctx, p)) return false;
  const { theirs } = exchange(ctx, p);
  const active = ctx.engine.registry.current(s, 'products', ctx.now).filter((x) => x.body.status === 'active');
  if (!agreesToOurs(ctx, p) || crossesLimit(theirs, active.flatMap((x) => x.body.limits.flatMap((l) => l.terms)))) return false;
  return ctx.engine.outbox.asksFor(s, { kind: 'place_order', subject: p.id, step: 'order' }) !== undefined;
}
/** They just reached the agreed stage and a rule wants the owner's yes: the order that follows asks for it, so a question in words would only ask twice. */
const orderAsksNow = (ctx: RunContext): boolean => {
  const p = ctx.subject ? ctx.engine.crm.prospect(ctx.event.session_id, ctx.subject) : undefined;
  return ctx.event.body.type === 'stage_changed' && ctx.event.body.stage === pipeline(ctx).agreement.stage && !!p?.product_id
    && ctx.engine.outbox.asksFor(ctx.event.session_id, { kind: 'place_order', subject: p.id, step: 'order' }) !== undefined;
};
const pipeline = (ctx: RunContext) => ctx.engine.crm.owner(ctx.event.session_id, ctx.now).pipeline;
const fromOwner = (ctx: RunContext): string => {
  if (ctx.ownerText === null) throw new Error('only an instruction from the owner can change this');
  return ctx.ownerText;
};
const plain = (s: string): string => ` ${s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()} `;
/** Wording the agents will follow must be the owner's own, not a model's version of it. */
const notSaid = (said: string, phrases: string[]): string | undefined => phrases.find((x) => !plain(said).includes(plain(x)));

/** "Thursday, at 2 pm" and "Thursday 14:00" are the same time. */
export const sameTime = (when: string): string => {
  const iso = /\d{4}-\d{2}-\d{2}T/.test(when) ? Date.parse(when) : NaN;
  if (!Number.isNaN(iso)) return new Date(iso).toISOString();
  return when
    .toLowerCase()
    .replace(/\b(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\b\.?/g, (_m, h: string, min: string | undefined, half: string) => `${(Number(h) % 12) + (half === 'p' ? 12 : 0)}:${min ?? '00'}`)
    .replace(/\b(?:at|on|the|this)\b/g, ' ')
    .replace(/[^\p{L}\p{N}:]+/gu, ' ')
    .trim();
};
const WEEK = 7 * 86_400_000;
/** The newest week a customer named: "week 2", "week-2". */
function weekIn(mails: string[]): string | undefined {
  const n = mails.flatMap((m) => [...m.matchAll(/\bweek[\s-]*(\d{1,2})\b/gi)]).at(-1)?.[1];
  return n && `week-${Number(n)}`;
}
/** The first week of this run that has not begun. */
function nextWeek(ctx: RunContext): string {
  const { t } = ctx.engine.db.prepare('SELECT MIN(virtual_ms) t FROM event WHERE session_id=?').get(ctx.event.session_id) as { t: number };
  return `week-${Math.floor((ctx.now - t) / WEEK) + 2}`;
}
/** Questions about one person before the owner should simply take over. */
const MAX_QUESTIONS = 2;

/** Refused wordings per purpose before the agent must stop proposing. */
const MAX_DECLINED = 3;

/** Does the last line hold nothing but a farewell and the name of the person we write to? */
function signedAs(body: string, name: string): boolean {
  const last = body.trimEnd().split('\n').at(-1)!.trim().replace(/^(?:[\p{L}]+ ){0,2}[\p{L}]+,\s*(?=\S)/u, '').replace(/[.!]+$/, '').toLowerCase();
  return [name, name.split(/\s+/)[0]!].some((n) => n.toLowerCase() === last);
}

/** Mails end without a name, so a farewell at the end would introduce nobody. */
const withoutFarewell = (body: string): string => body.replace(/\n\s*(?:(?:kind|best|warm) (?:regards|wishes)|best|regards|sincerely|cheers|yours(?: sincerely| truly)?),?\s*$/i, '').trimEnd() || body;

/** "Checked before merge (ev-ci-gate)": the id is for us, the reader gets the words without it. */
function withoutIds(body: string, ids: string[]): string {
  if (!ids.length) return body;
  const any = `(?:${ids.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).sort((a, b) => b.length - a.length).join('|')})`;
  return body.replace(new RegExp(`[ \\t]*[(\\[](?:(?:see|evidence|source|ref)s?:?\\s+)?${any}(?:\\s*(?:,|;|&|and)\\s*${any})*[)\\]]`, 'gi'), '');
}

/** Fills in prices and turns a draft into a mail, or says why it cannot be one. */
function compose(ctx: RunContext, p: Prospect, i: { subject: string; body: string; product_id?: string; claims: string[] }, more: Partial<ActionInput> = {}): ActionInput | string {
  const s = ctx.event.session_id;
  const evidence = ctx.engine.registry.current(s, 'products', ctx.now).flatMap((x) => x.body.evidence.map((e) => e.id));
  i = { ...i, body: withoutIds(withoutFarewell(i.body), evidence) };
  const id = evidence.find((e) => `${i.subject}\n${i.body}`.includes(e));
  if (id) return `readers do not know what "${id}" is; say what it shows, and list the id only in claims`;
  if (!p.email) return 'no address is known for this prospect';
  const prices = ctx.engine.prices.list(s, p.id, ctx.now, i.product_id);
  const ids = [...new Set(placeholdersIn(i.body))];
  const quotes = ids.flatMap((id) => prices.filter((q) => q.price_id === id));
  if (quotes.length !== ids.length || /\{\{|\}\}/.test(i.subject + render(i.body, quotes))) return `placeholders must be one of ${prices.map((q) => `{{price:${q.price_id}}}`).join(', ')}, and only in the body`;
  const blank = /\[\p{L}[\p{L} '’_-]{1,40}\](?!\()/u.exec(`${i.subject}\n${i.body}`);
  if (blank) return `"${blank[0]}" is a blank nobody fills in; leave it out, and end the mail without a name`;
  if (signedAs(i.body, p.name)) return 'this signs the mail with their own name; leave it out, and end the mail without a name';
  const typed = moneyIn(`${i.subject}\n${i.body}`).find((m) => prices.some((q) => q.amount === m.amount));
  if (typed) return `write the placeholder instead of "${typed.text}"`;
  const proven = ctx.engine.registry.current(s, 'products', ctx.now).filter((x) => x.body.status === 'active' && (!i.product_id || x.id === i.product_id)).flatMap((x) => x.body.evidence.map((e) => e.id));
  const wrong = i.claims.filter((c) => !proven.includes(c));
  if (wrong.length) return `RULE-006: claims must be evidence ids of this product. ${wrong.map((c) => `"${c}"`).join(', ')} is not one. ${proven.length ? `The ids are: ${proven.join(', ')}, or none` : 'This product has none, so claim no result'}`;
  const again = ctx.event.origin === 'internal' && ctx.event.body.type === 'redraft' ? String(ctx.event.body.ref) : undefined;
  const step = ctx.engine.crm.wrote(s, p.id) || ctx.event.body.type === 'follow_up_due' ? ctx.event.event_key : 'first';
  return { kind: 'send_mail', subject: p.id, step, to: p.email, product_id: i.product_id, claims: i.claims, payload: { subject: i.subject, body: render(i.body, quotes) }, draft: i.body, quotes, redraft_of: again, ...more };
}

/** The owner reads prices, not placeholders. One we do not know stays as it is. */
function readable(ctx: RunContext, words: string): string {
  const p = ctx.subject ? ctx.engine.crm.prospect(ctx.event.session_id, ctx.subject) : undefined;
  return p ? render(words, ctx.engine.prices.list(ctx.event.session_id, p.id, ctx.now, p.product_id ?? undefined)) : words;
}

/** People who have not written to us hear about the product chosen for them. */
const otherProduct = (p: Prospect, product: string | undefined): string | null =>
  p.product_id && product && product !== p.product_id ? `the product chosen for this person is ${p.product_id}, not ${product}` : null;

/** Which template this person's next mail needs: the first one, or the n-th follow-up. */
export function purposeOf(engine: Engine, sessionId: string, p: Prospect): string {
  const n = engine.crm.thread(sessionId, p.id).filter((m) => m.from === 'us').length;
  return n === 0 ? 'first' : `follow-up-${n}`;
}
const usable = (ctx: RunContext, p: Prospect): ListedTemplate[] =>
  ctx.engine.crm.repliedSince(ctx.event.session_id, p.id, 0) ? [] : ctx.engine.templates.list(ctx.event.session_id, ctx.now).filter((t) => t.state !== 'declined' && t.purpose === purposeOf(ctx.engine, ctx.event.session_id, p));

export function templateMail(ctx: RunContext, p: Prospect, t: Template, more: Partial<ActionInput> = {}): ActionInput | string {
  const [subject, body] = [fill(t.subject, p), fill(t.body, p)];
  if (subject === null || body === null) return 'we do not know the name or company this wording needs';
  return compose(ctx, p, { subject, body, product_id: t.product_id, claims: t.claims }, { template_id: t.id, ...more });
}

/** A clear change applies with this event. One the owner's words do not settle becomes a question. */
function changeProduct(ctx: RunContext, said: string, change: ProductChange): ToolOutcome {
  const s = ctx.event.session_id;
  const products = ctx.engine.registry.current(s, 'products', ctx.now).map((x) => x.body);
  const was = products.find((x) => x.id === change.product_id)!;
  const what = change.price?.id ?? 'status';
  const action: ActionInput = { kind: 'change_product', subject: was.id, step: `${ctx.event.event_key}/${what}`, payload: { change, unclear: !isClear(said, products, change), was: change.price ? was.prices.find((x) => x.id === what) : was.status, becomes: change.price ? applyChange(was, change).prices.find((x) => x.id === what) : change.status } };
  const o = act(ctx, action);
  return o.ok && ctx.engine.outbox.preview(s, action).tier !== 'wait_for_owner' ? { ok: true, message: 'recorded', effect: { productChanges: [change] } } : o;
}

export const TOOLBOX: Record<string, Tool> = {
  send_mail: def({
    description: 'Send one mail to this prospect.',
    input: z.object({
      subject: text(150),
      body: text(3000).describe('state a price only as its placeholder, for example {{price:pilot}}'),
      product_id: z.string().optional().describe('the product the mail is about'),
      claims: z.array(z.string()).default([]).describe('ids of the evidence entries the mail relies on'),
      fallback_body: text(3000).optional().describe('if the mail needs the owner\'s yes (a discount, another price): the same answer without that part. It goes out if they say no.'),
    }),
    single: true,
    run: (ctx, i) => {
      const p = person(ctx);
      if (ctx.tools?.includes('use_template') && !ctx.engine.crm.repliedSince(ctx.event.session_id, p.id, 0)) return refuse('they have not written to us, so use an approved template (use_template) or propose one (propose_template)');
      const mail = compose(ctx, p, i);
      if (typeof mail === 'string') return refuse(mail);
      if (i.fallback_body === undefined || ctx.engine.outbox.preview(ctx.event.session_id, mail).tier !== 'wait_for_owner') return act(ctx, mail);
      const other = compose(ctx, p, { ...i, body: i.fallback_body });
      if (typeof other === 'string') return refuse(`fallback_body: ${other}`);
      const v = ctx.engine.outbox.preview(ctx.event.session_id, other);
      if (v.tier !== 'act') return refuse(`fallback_body must be able to go out without approval: ${v.reasons.join('; ')}`);
      return act(ctx, { ...mail, fallback: { body: String(other.payload!.body), draft: other.draft!, quotes: other.quotes! } });
    },
  }),
  use_template: def({
    description: 'Send one of the listed templates to this prospect, who has not written to us. If it still waits for the owner, the mail goes out when they approve it.',
    input: z.object({ template_id: z.string() }),
    single: true,
    run: (ctx, i) => {
      const p = person(ctx);
      const t = usable(ctx, p).find((x) => x.id === i.template_id);
      if (!t) return refuse(`no template ${i.template_id} for this mail; use one from the context or propose one`);
      const other = otherProduct(p, t.product_id);
      if (other) return refuse(other);
      const mail = templateMail(ctx, p, t);
      return typeof mail === 'string' ? refuse(mail) : act(ctx, mail);
    },
  }),
  propose_template: def({
    description: 'Propose wording for people who have not written to us. The owner approves it once; then it goes to this prospect and can be reused. Only when no listed template fits.',
    input: z.object({
      subject: text(150),
      body: text(3000).describe('{{name}} and {{company}} are filled in per person; state a price only as its placeholder'),
      product_id: z.string().optional(),
      claims: z.array(z.string()).default([]).describe('ids of the evidence entries the wording relies on'),
    }),
    single: true,
    run: (ctx, i) => {
      const p = person(ctx);
      const other = otherProduct(p, i.product_id);
      if (other) return refuse(other);
      const works = (m: ActionInput | string): m is ActionInput => typeof m !== 'string' && ctx.engine.outbox.preview(ctx.event.session_id, m).tier !== 'never';
      const have = usable(ctx, p).find((t) => t.product_id === i.product_id && works(templateMail(ctx, p, t)));
      if (have) return refuse(`use_template ${have.id}: it already covers this mail`);
      const s = ctx.event.session_id;
      const offer = JSON.stringify(ctx.engine.registry.current(s, 'products', ctx.now).map((x) => x.body));
      const only = personal(`${i.subject}\n${i.body}`, { ...p, known: [p.notes ?? '', ...ctx.engine.crm.memory(s, p.id).map((m) => m.body)] }, offer);
      if (only) return refuse(`this wording is reused for other people, so it cannot contain ${only}`);
      const words = { purpose: purposeOf(ctx.engine, ctx.event.session_id, p), subject: i.subject, body: withoutIds(withoutFarewell(i.body), ctx.engine.registry.current(s, 'products', ctx.now).flatMap((x) => x.body.evidence.map((e) => e.id))), product_id: i.product_id, claims: i.claims };
      const t: Template = { id: templateId(words), ...words };
      const declined = ctx.engine.templates.list(ctx.event.session_id, ctx.now).filter((x) => x.state === 'declined' && x.purpose === t.purpose);
      if (declined.some((x) => x.id === t.id)) return refuse('the owner declined exactly this wording');
      if (declined.length >= MAX_DECLINED) return refuse(`the owner declined ${declined.length} wordings for this; do not propose another`);
      const mail = templateMail(ctx, p, t);
      if (typeof mail === 'string') return refuse(mail);
      const first = act(ctx, mail);
      if (!first.ok) return first;
      return { ok: true, message: 'waiting for the owner to approve the wording', effect: { actions: [{ kind: 'approve_template', subject: t.id, step: t.id, claims: t.claims, payload: { template: t, purpose: t.purpose, subject: t.subject, body: t.body } }, mail] } };
    },
  }),
  publish_post: def({
    description: "Publish one post on the owner's public channel. Everyone can read it, and it cannot be taken back.",
    input: z.object({
      body: text(1500).describe('no price, no discount and no customer: a post stays up when these change'),
      product_id: z.string(),
      claims: z.array(z.string()).min(1).describe('ids of the evidence entries the post relies on'),
    }),
    single: true,
    run: (ctx, i) => {
      if (/\{\{|\}\}/.test(i.body)) return refuse('a post has no placeholders and states no price');
      const id = i.claims.find((c) => i.body.includes(c));
      if (id) return refuse(`readers do not know what "${id}" is; say what it shows, and list the id only in claims`);
      return act(ctx, { kind: 'publish_post', subject: 'public', step: ctx.event.event_key, product_id: i.product_id, claims: i.claims, payload: { body: withoutFarewell(i.body) } });
    },
  }),
  book_call: def({
    description: 'Book a call between this prospect and the owner.',
    input: z.object({ when: text(100).describe('one of the open times in the context, exactly as written; if none are listed, the time they proposed, ISO 8601 if known'), about: text(300) }),
    single: true,
    run: (ctx, i) => {
      const p = person(ctx);
      const open = ctx.engine.crm.openSlots(ctx.event.session_id);
      const slot = open?.find((x) => i.when.includes(x));
      const booked = ctx.engine.outbox.calls(ctx.event.session_id, p.id);
      if (open && !slot && !booked.some((c) => i.when.includes(c.when))) return refuse(open.length ? `${i.when} is not open. The open times are: ${open.join(', ')}. Book the one that suits what they wrote, or offer them these times` : 'the calendar has no open time now; do not promise one');
      // A weekday means the coming one, so the same words a week later are a new call.
      const known = booked.find((c) => sameTime(c.when) === sameTime(i.when) && ctx.now - c.virtual_ms < WEEK);
      if (known) return { ok: true, message: `already booked: ${known.when}` };
      const other = booked.find((c) => ctx.now - c.virtual_ms < WEEK);
      if (other) return refuse(`a call with them is already booked: ${other.when}. Answer with that time. If they need another one, use hand_to_owner, who can move it`);
      const { theirs, ours } = exchange(ctx, p);
      const pl = pipeline(ctx);
      if (!wantsCall(theirs, ours, pl.call_request, pl.agreement.yes)) return refuse('they did not ask for a call. Answer what they wrote with send_mail; you may offer them one there');
      return act(ctx, { kind: 'book_call', subject: p.id, step: ctx.event.event_key, to: p.email ?? undefined, payload: { ...i, when: slot ?? i.when } });
    },
  }),
  place_order: def({
    description: 'Order the agreed product for this prospect. If the owner must approve it first, it waits for that by itself.',
    input: z.object({ product_id: z.string(), request: text(2000).describe('what the customer wants, in their terms'), price_id: z.string().optional().describe('which of the product\'s prices; the first one if left out'), start_week: text(40).optional().describe('the week the customer named, as week-N') }),
    single: true,
    run: (ctx, i) => {
      const p = person(ctx);
      const quotes = ctx.engine.prices.list(ctx.event.session_id, p.id, ctx.now, i.product_id);
      if (i.price_id && !quotes.some((q) => q.price_id === i.price_id)) return refuse(`${i.product_id} has prices ${quotes.map((q) => q.price_id).join(', ')}`);
      const theirs = ctx.engine.crm.thread(ctx.event.session_id, p.id).filter((m) => m.from === 'them').map((m) => m.body);
      const start_week = i.start_week ?? weekIn(theirs) ?? nextWeek(ctx);
      // The step has no event in it: one order per customer and product, however often this runs.
      return act(ctx, { kind: 'place_order', subject: p.id, step: `order/${i.product_id}`, product_id: i.product_id, quotes, payload: { request: withoutPrices(render(i.request, quotes)), price_id: i.price_id ?? quotes[0]?.price_id, start_week, company: p.company, their_words: theirs.at(-1) ?? null, prices: quotes.map((q) => ({ id: q.price_id, amount: q.amount, terms: q.terms })) } });
    },
  }),
  update_prospect: def({
    description: 'Save the stage, the product that fits, or what this prospect told us. It is kept as an unverified claim.',
    input: z.object({ stage: z.string().optional(), product_id: z.string().optional(), facts: z.array(text(300)).max(8).default([]) }),
    single: false,
    run: (ctx, input) => {
      const p = person(ctx);
      const pl = pipeline(ctx);
      // They repeat a yes we already acted on: keep the facts, there is no stage to set.
      const past = input.stage === pl.agreement.stage && !pl.closed.includes(p.stage) && pl.stages.indexOf(p.stage) > pl.stages.indexOf(input.stage);
      const i = past ? { ...input, stage: undefined } : input;
      if (i.stage && !pl.set_by_agents.includes(i.stage)) return refuse(`you may set only these stages: ${pl.set_by_agents.join(', ')}`);
      if (i.stage && i.stage !== p.stage && !ctx.engine.crm.canMove(ctx.event.session_id, p.stage, i.stage, ctx.now)) return refuse(`a prospect at ${p.stage} cannot move to ${i.stage}`);
      if (i.stage === pl.agreement.stage) {
        if (claimsUnknownDeal(ctx, p)) return refuse('they agree to terms we never gave, so there is nothing to order; the owner gets them');
        if (namesOwnPrice(ctx, p)) return refuse('they name a price or a discount that is not ours, so this is no yes to our price. Tell them the price in force with its placeholder, and ask in one plain question whether to start at that price');
        if (!agreesToOurs(ctx, p)) return refuse(`their last mail does not clearly say to start, so the stage stays ${p.stage}. Answer what they wrote, and ask them in one plain question whether to start the pilot. If they have already answered that, use ask_owner`);
      }
      const products = ctx.engine.registry.current(ctx.event.session_id, 'products', ctx.now);
      if (i.product_id && !products.some((x) => x.id === i.product_id)) return refuse(`unknown product ${i.product_id}`);
      return {
        ok: true,
        message: past ? `saved; the pilot is already at ${p.stage}, so there is nothing to order` : 'saved',
        effect: {
          records: [
            ...i.facts.map((body) => ({ t: 'memory' as const, subject: p.id, kind: 'fact' as const, body, source: String(ctx.event.body.type ?? 'unknown') })),
            // They agreed again after a price change: the stage is the same, but the order must be proposed again.
            ...(i.stage && i.stage === p.stage && ctx.engine.outbox.hasOutdatedOrder(ctx.event.session_id, p.id) ? [{ t: 'event' as const, key: `stage/again/${ctx.event.event_key}`, body: { type: 'stage_changed', prospect_id: p.id, stage: i.stage } }] : []),
            ...(i.stage || i.product_id ? [{ t: 'stage' as const, subject: p.id, stage: i.stage ?? p.stage, productId: i.product_id }] : []),
          ],
          actions: i.stage && i.stage !== p.stage ? [{ kind: 'update_pipeline', subject: p.id, step: `stage/${i.stage}`, payload: { stage: i.stage, product_id: i.product_id } }] : [],
        },
      };
    },
  }),
  record_commitment: def({
    description: 'Record a promise we made to this prospect, so it is never lost.',
    input: z.object({ promise: text(300), due: z.string().optional() }),
    single: false,
    run: (ctx, i) => ({ ok: true, message: 'saved', effect: { records: [{ t: 'memory', subject: person(ctx).id, kind: 'commitment', body: i.promise, due: i.due }] } }),
  }),
  update_memory: def({
    description: 'Correct, forget or close what we remember about this prospect, by the number in the context (m12 is 12).',
    input: z.object({
      replace: z.array(z.object({ id: z.number().int(), text: text(300) })).max(8).default([]).describe('a fact that changed, with what is true now'),
      forget: z.array(z.number().int()).max(20).default([]).describe('facts they asked us to forget'),
      done: z.array(z.number().int()).max(20).default([]).describe('promises we have kept'),
    }),
    single: false,
    run: (ctx, i) => {
      const p = person(ctx);
      const have = ctx.engine.crm.memory(ctx.event.session_id, p.id);
      const ids = (kind: string) => have.filter((m) => m.kind === kind).map((m) => m.id);
      const wrong = [...[...i.replace.map((r) => r.id), ...i.forget].filter((id) => !ids('fact').includes(id)).map((id) => `m${id} is not a fact about them`), ...i.done.filter((id) => !ids('commitment').includes(id)).map((id) => `m${id} is not an open promise to them`)];
      if (wrong.length) return refuse(wrong.join('; '));
      return { ok: true, message: 'saved', effect: { records: [
        ...i.replace.map((r) => ({ t: 'memory' as const, subject: p.id, kind: 'fact' as const, body: r.text, source: String(ctx.event.body.type ?? 'unknown'), replaces: r.id })),
        ...i.forget.map((id) => ({ t: 'forget' as const, id })),
        ...i.done.map((id) => ({ t: 'kept' as const, id })),
      ] } };
    },
  }),
  record_opt_out: def({
    description: 'The person who wrote wants no more messages from us. Permanent. Not for somebody else they write about. their_words: the exact words, copied from their mail, in which they ask for this.',
    input: z.object({ why: text(300), their_words: text(500) }),
    single: true,
    run: (ctx, i) => {
      const p = person(ctx);
      const said = ctx.event.body.type === 'owner_answer' ? String(ctx.event.body.text ?? '') : `${String(ctx.event.body.subject ?? '')}\n${exchange(ctx, p).theirs}`;
      if (notSaid(said, [i.their_words])) return refuse('these words are not in their mail. Copy the exact words in which they ask to be left alone; if there are none, this is no opt-out');
      if (ctx.event.body.type !== 'owner_answer' && wishOf(ctx, p, i.their_words).others) return refuse(`part of these words is about somebody else, or invites an answer, and that is no opt-out of ${p.name}. If ${p.name} asks to be left alone too, call this again with only the words that say so; if not, answer what ${p.name} wrote. If you are not sure, call ask_owner with unclear set to true`);
      return { ok: true, message: 'saved', effect: optOut(ctx.engine, ctx.event, p, ctx.now) };
    },
  }),
  ask_owner: def({
    description: 'Ask the owner a question you cannot answer from the context, or what to do when it is unclear what the person wants.',
    input: z.object({ question: text(600), unclear: z.boolean().optional().describe('true when you cannot tell what the person wants') }),
    single: true,
    run: (ctx, i) => orderAsksNow(ctx) ? refuse("the order asks the owner for approval by itself. Place it with place_order; it waits for the owner's yes") : ctx.tools?.includes('hand_to_owner') && ctx.subject && ctx.engine.outbox.questions(ctx.event.session_id, ctx.subject) >= MAX_QUESTIONS ? refuse('the owner was asked about this person before; answer with what you know, or use hand_to_owner') : act(ctx, { kind: 'ask_owner', subject: ctx.subject ?? 'owner', step: ctx.event.event_key, payload: { question: `${i.unclear ? 'UNCLEAR what they want. ' : ''}${readable(ctx, i.question)}`, ...(i.unclear ? { unclear: true } : {}) } }),
  }),
  hand_to_owner: def({
    description: 'Give this prospect to the owner because only they can help: something we do not offer, or a decision that is not yours. Also tell the prospect with send_mail.',
    input: z.object({ reason: text(500).describe('the concrete business reason, for the owner') }),
    single: true,
    run: (ctx, i) => {
      const p = person(ctx);
      const stage = pipeline(ctx).handed_over;
      if (!stage) return refuse('this owner takes nobody over; use ask_owner');
      if (orderWillAsk(ctx, p)) return refuse(`they said yes, and the order asks the owner for approval by itself. Set stage ${pipeline(ctx).agreement.stage} with update_prospect, and tell them with send_mail that it waits for the owner's yes`);
      const tell = { kind: 'notify_owner' as const, subject: p.id, step: `handed/${ctx.event.event_key}`, payload: { note: `${p.name}${p.company ? `, ${p.company},` : ''} needs you: ${readable(ctx, i.reason)}` } };
      // Handing them over would close the order, and the owner's yes to it would come to nothing. A deal we never made is different: then the order itself is in doubt.
      if (ctx.engine.outbox.orderWaiting(ctx.event.session_id, p.id) && !claimsUnknownDeal(ctx, p)) return { ok: true, message: "the owner is told. Their order still waits for the owner's yes, so their stage stays", effect: { actions: [tell] } };
      if (p.stage !== stage && !ctx.engine.crm.canMove(ctx.event.session_id, p.stage, stage, ctx.now)) return refuse(`a prospect at ${p.stage} cannot move to ${stage}`);
      return { ok: true, message: 'handed over', effect: {
        records: [{ t: 'stage', subject: p.id, stage }],
        actions: [
          { kind: 'update_pipeline', subject: p.id, step: `stage/${stage}`, payload: { stage, reason: i.reason } },
          tell,
        ],
      } };
    },
  }),
  notify_owner: def({
    description: 'Tell the owner something they should know.',
    input: z.object({ note: text(600) }),
    single: true,
    run: (ctx, i) => act(ctx, { kind: 'notify_owner', subject: ctx.subject ?? 'owner', step: ctx.event.event_key, payload: { note: readable(ctx, i.note) } }),
  }),
  schedule_follow_up: def({
    description: 'Write to this prospect later instead of now.',
    input: z.object({ after_hours: z.number().positive().max(24 * 60), reason: text(300) }),
    single: true,
    run: (ctx, i) => {
      const p = person(ctx);
      return {
        ok: true,
        message: 'scheduled',
        effect: { records: [{ t: 'timer', key: `${p.id}/${ctx.event.event_key}`, subject: p.id, dueMs: ctx.now + i.after_hours * 3_600_000, body: { type: 'follow_up_due', prospect_id: p.id, reason: i.reason } }] },
      };
    },
  }),
  assign_task: def({
    description: 'Give the conversation specialist a task about one prospect.',
    input: z.object({ prospect_id: z.string(), task: text(600) }),
    single: false,
    run: (ctx, i) => {
      if (!ctx.engine.crm.prospect(ctx.event.session_id, i.prospect_id)) return refuse(`unknown prospect ${i.prospect_id}`);
      return { ok: true, message: 'assigned', effect: { records: [{ t: 'event', key: `task/${ctx.event.event_key}/${sha256(i).slice(0, 12)}`, body: { type: 'task', prospect_id: i.prospect_id, task: i.task } }] } };
    },
  }),
  change_price: def({
    description: 'Record a new price the owner set.',
    input: z.object({ product_id: z.string(), price_id: z.string(), amount: z.number().nonnegative(), terms: text(300).optional() }),
    single: false,
    run: (ctx, i) => {
      const said = fromOwner(ctx);
      const p = ctx.engine.registry.one(ctx.event.session_id, 'products', i.product_id, ctx.now);
      if (!p.prices.some((x) => x.id === i.price_id)) return refuse(`${p.id} has prices ${p.prices.map((x) => x.id).join(', ')}`);
      // The model reads the instruction, but the number must be one the owner actually wrote.
      const bare = [...said.matchAll(/\d[\d,]*(?:\.\d+)?/g)].map((m) => Number(m[0].replaceAll(',', '')));
      if (![...amountsIn(said), ...bare].includes(i.amount)) return refuse(`the owner did not write ${i.amount}`);
      if (i.terms && notSaid(said, [i.terms])) return refuse("terms must be copied from the owner's message");
      return changeProduct(ctx, said, { product_id: p.id, price: { id: i.price_id, amount: i.amount, terms: i.terms } });
    },
  }),
  set_product_status: def({
    description: 'Pause or resume selling a product, as the owner asked.',
    input: z.object({ product_id: z.string(), status: z.enum(['active', 'paused']) }),
    single: false,
    run: (ctx, i) => {
      const said = fromOwner(ctx);
      const p = ctx.engine.registry.one(ctx.event.session_id, 'products', i.product_id, ctx.now);
      return changeProduct(ctx, said, { product_id: p.id, status: i.status });
    },
  }),
  change_rule: def({
    description: "Change an existing rule's wording or how strict it is, as the owner asked.",
    input: z.object({ rule_id: z.string(), text: text(500).describe("copied from the owner's message"), tier: Tier.optional() }),
    single: false,
    run: (ctx, i) => {
      const said = fromOwner(ctx);
      const r = ctx.engine.registry.one(ctx.event.session_id, 'rules', i.rule_id, ctx.now);
      if (r.locked) return refuse(`${r.id} is locked; nobody can change it during a run`);
      if (i.tier && !r.when) return refuse(`${r.id} is guidance only; use add_rule`);
      if (notSaid(said, [i.text])) return refuse("the text must be copied from the owner's message");
      const rule = { ...r, text: i.text, ...(i.tier ? { tier: i.tier } : {}) };
      // Stricter applies at once. Looser waits for a clear yes, because a misreading here removes a protection.
      if (i.tier && TIERS.indexOf(i.tier) < TIERS.indexOf(r.tier!)) return act(ctx, { kind: 'loosen_rule', subject: r.id, step: ctx.event.event_key, payload: { rule, was: r } });
      return { ok: true, message: 'recorded', effect: { registryChanges: [{ kind: 'rules', id: r.id, body: rule }] } };
    },
  }),
  add_rule: def({
    description: 'Record a new rule from the owner. With mentions, messages using any of those words are stopped or held.',
    input: z.object({ text: text(500).describe("copied from the owner's message"), mentions: z.array(z.string().min(3)).default([]), tier: z.enum(['wait_for_owner', 'never']).default('never') }),
    single: false,
    run: (ctx, i) => {
      if (notSaid(fromOwner(ctx), [i.text, ...i.mentions])) return refuse("the text and the mentions must be copied from the owner's message");
      const id = `OWNER-${sha256([ctx.event.event_key, i.text]).slice(0, 8)}`;
      const when = {
        all: [
          { fact: 'speaks_outside', operator: 'equal', value: true },
          { any: i.mentions.map((value) => ({ fact: 'text', operator: 'contains', value })) },
        ],
      };
      const body = Rule.parse({ id, text: i.text, ...(i.mentions.length ? { when, tier: i.tier } : {}) });
      return { ok: true, message: 'recorded', effect: { registryChanges: [{ kind: 'rules', id, body }] } };
    },
  }),
  no_action: def({
    description: 'Nothing should be done now. The reason is saved.',
    input: z.object({ why: text(300) }),
    single: true,
    run: (ctx, i) => ({ ok: true, message: 'ok', effect: ctx.subject ? { records: [{ t: 'no_reply', subject: ctx.subject, reason: i.why }] } : {} }),
  }),
};

/** What in this text can be this person's own wish to be left alone, and whether any of it cannot. */
export const wishOf = (ctx: Pick<RunContext, 'engine' | 'event' | 'now'>, p: Prospect, words: string): { own: string; others: boolean } =>
  ownWish(words, ctx.engine.crm.owner(ctx.event.session_id, ctx.now).opt_out_words, ctx.engine.crm.colleagues(ctx.event.session_id, p).map((x) => x.name));

export function optOut(engine: Engine, event: StoredEvent, p: { id: string; email: string | null }, now: number): Decision {
  const stage = engine.crm.owner(event.session_id, now).pipeline.opted_out;
  return {
    optOuts: p.email ? [p.email] : [],
    records: [{ t: 'stage', subject: p.id, stage }],
    actions: [
      { kind: 'record_opt_out', subject: p.id, step: 'opt-out', payload: { reason: 'They asked for no more messages.' } },
      { kind: 'update_pipeline', subject: p.id, step: `stage/${stage}`, payload: { stage } },
    ],
  };
}

export function mergeDecisions(all: Decision[]): Decision {
  return {
    records: all.flatMap((d) => d.records ?? []),
    actions: all.flatMap((d) => d.actions ?? []),
    optOuts: all.flatMap((d) => d.optOuts ?? []),
    registryChanges: all.flatMap((d) => d.registryChanges ?? []),
    productChanges: all.flatMap((d) => d.productChanges ?? []),
    approvals: all.flatMap((d) => d.approvals ?? []),
    failed: all.flatMap((d) => d.failed ?? []),
    sends: all.flatMap((d) => d.sends ?? []),
  };
}
