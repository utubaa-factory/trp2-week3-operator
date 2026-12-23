import { z } from 'zod';
import type { Decision, Engine } from '../engine.ts';
import { amountsIn, type ActionInput } from '../policy/gate.ts';
import { moneyIn } from '../policy/money.ts';
import { placeholdersIn, render } from '../policy/prices.ts';
import { Rule, Tier, TIERS } from '../registry/schemas.ts';
import type { StoredEvent } from '../store/events.ts';
import { sha256 } from '../hash.ts';

export type RunContext = { engine: Engine; event: StoredEvent; now: number; subject: string | null; ownerText: string | null };
export type ToolOutcome = { ok: boolean; message: string; effect?: Decision };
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
  const v = ctx.engine.outbox.preview(ctx.event.session_id, action);
  if (v.tier === 'never') return refuse(v.reasons.join('; '));
  return { ok: true, message: v.tier === 'wait_for_owner' ? `waiting for the owner: ${v.reasons.join('; ')}` : 'queued', effect: { actions: [action] } };
}
/** Agents never name a recipient or a prospect: both come from the event being handled. */
function person(ctx: RunContext) {
  const p = ctx.subject ? ctx.engine.crm.prospect(ctx.event.session_id, ctx.subject) : undefined;
  if (!p) throw new Error('this run has no prospect');
  return p;
}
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

export const TOOLBOX: Record<string, Tool> = {
  send_mail: def({
    description: 'Send one mail to this prospect.',
    input: z.object({
      subject: text(150),
      body: text(3000).describe('state a price only as its placeholder, for example {{price:pilot}}'),
      product_id: z.string().optional().describe('the product the mail is about'),
      claims: z.array(z.string()).default([]).describe('ids of the evidence entries the mail relies on'),
    }),
    single: true,
    run: (ctx, i) => {
      const p = person(ctx);
      if (!p.email) return refuse('no address is known for this prospect');
      const prices = ctx.engine.prices.list(ctx.event.session_id, p.id, ctx.now, i.product_id);
      const ids = [...new Set(placeholdersIn(i.body))];
      const quotes = ids.flatMap((id) => prices.filter((q) => q.price_id === id));
      if (quotes.length !== ids.length || /\{\{|\}\}/.test(i.subject + render(i.body, quotes))) return refuse(`placeholders must be one of ${prices.map((q) => `{{price:${q.price_id}}}`).join(', ')}, and only in the body`);
      const typed = moneyIn(`${i.subject}\n${i.body}`).find((m) => prices.some((q) => q.amount === m.amount));
      if (typed) return refuse(`write the placeholder instead of "${typed.text}"`);
      const again = ctx.event.origin === 'internal' && ctx.event.body.type === 'redraft' ? String(ctx.event.body.ref) : undefined;
      const first = !ctx.engine.crm.wrote(ctx.event.session_id, p.id);
      return act(ctx, { kind: 'send_mail', subject: p.id, step: first ? 'first' : ctx.event.event_key, to: p.email, product_id: i.product_id, claims: i.claims, payload: { subject: i.subject, body: render(i.body, quotes) }, draft: i.body, quotes, redraft_of: again });
    },
  }),
  book_call: def({
    description: 'Book a call between this prospect and the owner.',
    input: z.object({ when: text(100).describe('the time the prospect proposed, ISO 8601 if known'), about: text(300) }),
    single: true,
    run: (ctx, i) => {
      const p = person(ctx);
      // A weekday means the coming one, so the same words a week later are a new call.
      const known = ctx.engine.outbox.calls(ctx.event.session_id, p.id).find((c) => sameTime(c.when) === sameTime(i.when) && ctx.now - c.virtual_ms < WEEK);
      if (known) return { ok: true, message: `already booked: ${known.when}` };
      return act(ctx, { kind: 'book_call', subject: p.id, step: ctx.event.event_key, to: p.email ?? undefined, payload: i });
    },
  }),
  place_order: def({
    description: 'Order the agreed product for this prospect. The owner approves it first.',
    input: z.object({ product_id: z.string(), request: text(2000).describe('what the customer wants, in their terms') }),
    single: true,
    run: (ctx, i) => {
      const p = person(ctx);
      const quotes = ctx.engine.prices.list(ctx.event.session_id, p.id, ctx.now, i.product_id);
      // The step has no event in it: one order per customer and product, however often this runs.
      return act(ctx, { kind: 'place_order', subject: p.id, step: `order/${i.product_id}`, product_id: i.product_id, quotes, payload: { request: i.request, company: p.company, their_words: ctx.engine.crm.thread(ctx.event.session_id, p.id).filter((m) => m.from === 'them').at(-1)?.body ?? null, prices: quotes.map((q) => ({ id: q.price_id, amount: q.amount, terms: q.terms })) } });
    },
  }),
  update_prospect: def({
    description: 'Save the stage, the product that fits, or what this prospect told us. It is kept as an unverified claim.',
    input: z.object({ stage: z.string().optional(), product_id: z.string().optional(), facts: z.array(text(300)).max(8).default([]) }),
    single: false,
    run: (ctx, i) => {
      const p = person(ctx);
      const pl = pipeline(ctx);
      if (i.stage && !pl.set_by_agents.includes(i.stage)) return refuse(`you may set only these stages: ${pl.set_by_agents.join(', ')}`);
      if (i.stage && i.stage !== p.stage && !ctx.engine.crm.canMove(ctx.event.session_id, p.stage, i.stage, ctx.now)) return refuse(`a prospect at ${p.stage} cannot move to ${i.stage}`);
      const products = ctx.engine.registry.current(ctx.event.session_id, 'products', ctx.now);
      if (i.product_id && !products.some((x) => x.id === i.product_id)) return refuse(`unknown product ${i.product_id}`);
      return {
        ok: true,
        message: 'saved',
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
  record_opt_out: def({
    description: 'This prospect wants no more messages. Permanent.',
    input: z.object({ why: text(300) }),
    single: true,
    run: (ctx) => ({ ok: true, message: 'saved', effect: optOut(ctx.engine, ctx.event, person(ctx), ctx.now) }),
  }),
  ask_owner: def({
    description: 'Ask the owner a question you cannot answer from the context.',
    input: z.object({ question: text(600) }),
    single: true,
    run: (ctx, i) => act(ctx, { kind: 'ask_owner', subject: ctx.subject ?? 'owner', step: ctx.event.event_key, payload: i }),
  }),
  notify_owner: def({
    description: 'Tell the owner something they should know.',
    input: z.object({ note: text(600) }),
    single: true,
    run: (ctx, i) => act(ctx, { kind: 'notify_owner', subject: ctx.subject ?? 'owner', step: ctx.event.event_key, payload: i }),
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
      const prices = p.prices.map((x) => (x.id === i.price_id ? { ...x, amount: i.amount, terms: i.terms ?? x.terms } : x));
      return { ok: true, message: 'recorded', effect: { registryChanges: [{ kind: 'products', id: p.id, body: { ...p, prices } }] } };
    },
  }),
  set_product_status: def({
    description: 'Pause or resume selling a product, as the owner asked.',
    input: z.object({ product_id: z.string(), status: z.enum(['active', 'paused']) }),
    single: false,
    run: (ctx, i) => {
      fromOwner(ctx);
      const p = ctx.engine.registry.one(ctx.event.session_id, 'products', i.product_id, ctx.now);
      return { ok: true, message: 'recorded', effect: { registryChanges: [{ kind: 'products', id: p.id, body: { ...p, status: i.status } }] } };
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
          { fact: 'contacts_person', operator: 'equal', value: true },
          { any: i.mentions.map((value) => ({ fact: 'text', operator: 'contains', value })) },
        ],
      };
      const body = Rule.parse({ id, text: i.text, ...(i.mentions.length ? { when, tier: i.tier } : {}) });
      return { ok: true, message: 'recorded', effect: { registryChanges: [{ kind: 'rules', id, body }] } };
    },
  }),
  no_action: def({ description: 'Nothing should be done now.', input: z.object({ why: text(300) }), single: true, run: () => ({ ok: true, message: 'ok' }) }),
};

export function optOut(engine: Engine, event: StoredEvent, p: { id: string; email: string | null }, now: number): Decision {
  const stage = engine.crm.owner(event.session_id, now).pipeline.opted_out;
  return {
    optOuts: p.email ? [p.email] : [],
    records: [{ t: 'stage', subject: p.id, stage }],
    actions: [{ kind: 'update_pipeline', subject: p.id, step: `stage/${stage}`, payload: { stage } }],
  };
}

export function mergeDecisions(all: Decision[]): Decision {
  return {
    records: all.flatMap((d) => d.records ?? []),
    actions: all.flatMap((d) => d.actions ?? []),
    optOuts: all.flatMap((d) => d.optOuts ?? []),
    registryChanges: all.flatMap((d) => d.registryChanges ?? []),
    approvals: all.flatMap((d) => d.approvals ?? []),
    failed: all.flatMap((d) => d.failed ?? []),
    sends: all.flatMap((d) => d.sends ?? []),
  };
}
