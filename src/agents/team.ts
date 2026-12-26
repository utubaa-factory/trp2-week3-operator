import type { Decision, Engine, Handler } from '../engine.ts';
import type { Model } from '../model/model.ts';
import { moneyIn } from '../policy/money.ts';
import { amountsIn, contactHash, type Action } from '../policy/gate.ts';
import type { StoredEvent } from '../store/events.ts';
import type { Rule } from '../registry/schemas.ts';
import type { Rec } from '../store/crm.ts';
import { quote, quoteOutside } from './context.ts';
import { runAgent } from './executor.ts';
import { applyChange, PRICE_HOLD } from '../policy/owner-changes.ts';
import { claimsUnknownDeal, exchange, mergeDecisions, optOut, orderWillAsk, templateMail, TOOLBOX } from './tools.ts';
import { sha256 } from '../hash.ts';
import { clearlyAgrees } from '../policy/agreement.ts';

type Body = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);

/** Events only our own code may create. The same type arriving from outside is treated as unknown. */
const INTERNAL = ['stage_changed', 'follow_up_due', 'task', 'owner_answer', 'redraft', 'quote_honored', 'template_declined', 'reopened', 'post_due'];
const EXTERNAL = ['session_started', 'prospect_added', 'mail_received', 'owner_decision', 'owner_message', 'order_status'];

export function typeOf(body: Body, origin: 'external' | 'internal'): string {
  const t = String(body.type ?? '');
  return (origin === 'internal' ? INTERNAL : EXTERNAL).includes(t) ? t : 'other';
}

/** What must wait until this event has been read: everyone for an owner change or something we do not recognise, one person for their mail. */
export function holdFor(body: Body): string | null {
  const t = typeOf(body, 'external');
  if (t === 'owner_message' || t === 'other') return '*';
  const from = str(body.from);
  return t === 'mail_received' && from ? contactHash(from) : null;
}

/** Clear requests to stop. Handled in code, so they work even when no model is available. */
export const asksToStop = (text: string): boolean =>
  /\b(unsubscribe|opt(?:ing)?[ -]?out|(?:stop|quit) (?:e-?mail|writ|contact|messag|send)\w*|(?:do not|don['’]?t|never) (?:e-?mail|write|contact|message)(?: to)? (?:me|us)|(?:take|remove) (?:me|us) (?:off|from)|opt(?:ing)? (?:me|us|my \w+) out|leave (?:me|us) alone|no more (?:e-?mails?|messages))\b/i.test(text);

/** Turns one event into decisions: plain code where the answer is certain, one specialist where it needs judgement. */
export function team(model: Model): (engine: Engine) => Handler {
  return (engine) => async (event) => {
    const { crm } = engine;
    const s = event.session_id;
    const now = Math.max(event.virtual_ms, engine.sessions.get(s)!.virtual_ms);
    const body = event.body;
    const type = typeOf(body, event.origin);
    const pl = crm.owner(s, now).pipeline;

    const run = async (trigger: string, key: string, subject: string | null, ownerText: string | null = null, missing?: (d: Decision) => string | undefined): Promise<Decision> => {
      const agents = engine.registry.current(s, 'agents', now).filter((a) => !a.body.abstract && a.body.triggers.includes(key));
      if (agents.length > 1) throw new Error(`several agents answer ${key}: ${agents.map((a) => a.id).join(', ')}`);
      return agents[0] ? runAgent({ engine, event, now, subject, ownerText }, agents[0].id, trigger, model, missing) : {};
    };
    /** A mail is only done when it has an outcome: an answer, a question to the owner, or a reason to stay quiet. */
    const needsOutcome = (id: string) => (d: Decision): string | undefined =>
      !toldThem(d, pl.handed_over) ? 'They are handed over, but they do not know it yet. Tell them with send_mail, plainly, what we do not offer or cannot decide here, and that the owner will look at it.'
      : answered(d, crm.prospect(s, id)!.stage) || hasReason(d) ? undefined : 'That is saved, but their mail has no outcome yet. Answer with send_mail, ask the owner with ask_owner, or call no_action and say why no answer is needed.';
    const known = (id: unknown) => {
      const p = crm.prospect(s, String(id ?? ''));
      if (!p) throw new Error(`unknown prospect ${String(id)}`);
      return p;
    };

    switch (type) {
      case 'prospect_added': {
        const p = (body.prospect ?? {}) as Body;
        const id = str(p.id) ?? str(p.email);
        if (!id) throw new Error('prospect has no id or email');
        // They said no before this run began: known, but never written to.
        if (p.opted_out === true) {
          commitFirst(engine, event, [{ t: 'prospect', id, name: str(p.name) ?? id, email: str(p.email), company: str(p.company), role: str(p.role) }]);
          return { ...optOut(engine, event, crm.prospect(s, id)!, now), actions: [] };
        }
        const rec: Rec = { t: 'prospect', id, name: str(p.name) ?? id, email: str(p.email), company: str(p.company), role: str(p.role), notes: str(p.notes) };
        commitFirst(engine, event, [rec]);
        // The owner picked them already: there is nothing to research, only a product to name if there is just one.
        if (str(p.stage)) {
          const sold = engine.registry.current(s, 'products', now).filter((x) => x.body.status === 'active');
          return { records: [{ t: 'stage', subject: crm.prospect(s, id) ? id : known(crm.byEmail(s, str(p.email) ?? '')?.id).id, stage: str(p.stage)!, productId: sold.length === 1 ? sold[0]!.id : undefined }] };
        }
        return run('A new prospect was added.', type, crm.prospect(s, id) ? id : known(crm.byEmail(s, str(p.email) ?? '')?.id).id);
      }
      case 'mail_received': {
        const from = str(body.from);
        if (!from) throw new Error('mail has no sender');
        const text = str(body.body) ?? '';
        let p = crm.byEmail(s, from) ?? crm.prospect(s, from);
        if (!p) {
          commitFirst(engine, event, [{ t: 'prospect', id: from.trim().toLowerCase(), name: from, email: from, company: str(body.company) }]);
          p = crm.byEmail(s, from)!;
        }
        const inbound: Rec[] = [{ t: 'inbound', subject: p.id, title: str(body.subject), body: text }];
        if (p.stage === pl.opted_out) return { records: inbound, actions: [{ kind: 'notify_owner', subject: p.id, step: event.event_key, payload: { note: `${p.name} asked for no messages earlier and has now written to us. I have not replied.` } }] };
        if (asksToStop(`${str(body.subject) ?? ''}\n${text}`)) return mergeDecisions([{ records: inbound }, optOut(engine, event, p, now)]);
        // Someone at their company said no for themselves only: this person wrote on their own, and only they get an answer.
        const colleague = crm.colleagues(s, p).some((x) => x.stage === pl.opted_out);
        const noted: Decision = colleague ? { actions: [{ kind: 'record_colleague', subject: p.id, step: 'colleague', payload: { note: `${p.name} wrote to us on their own: ${text.slice(0, 500)}` } }] } : {};
        // They did reply, whatever the agent makes of it; later stages build on that.
        if (pl.moves.reply) commitFirst(engine, event, [{ t: 'stage', subject: p.id, stage: pl.moves.reply }]);
        const { theirs, ours } = exchange({ engine, event, now, subject: p.id, ownerText: null }, p);
        const me = { engine, event, now, subject: p.id, ownerText: null };
        const claimed = pl.handed_over !== undefined && claimsUnknownDeal(me, p);
        const yes = !claimed && crm.canMove(s, crm.prospect(s, p.id)!.stage, pl.agreement.stage, now) && clearlyAgrees(theirs, ours, pl.agreement);
        const hint = yes ? `\nThis mail passes our check for a clear yes. If you read it the same way, set stage ${pl.agreement.stage} now. If you do not, ask them in one plain question.${orderWillAsk({ engine, event, now, subject: p.id, ownerText: null }, crm.prospect(s, p.id)!) ? ' A rule wants the owner\'s yes for this order. The order asks for it by itself, so do not hand them over and do not ask the owner; tell them it waits for that yes.' : ''}` : claimed ? '\nThey say we agreed to better terms, but we have no record of that. Only the owner can settle it, so they are handed to the owner now. Do not ask the owner and do not order anything. With send_mail, tell them plainly that we have no record of it, what the price is, and that the owner will look at it.' : '';
        const d = await run(`They just wrote:\n${quote(`${str(body.subject) ? `Subject: ${str(body.subject)}\n` : ''}${text}`)}${hint}`, type, p.id, null, needsOutcome(p.id));
        const settled = answered(d, crm.prospect(s, p.id)!.stage) || (!text.includes('?') && hasReason(d));
        const over = claimed && !d.records?.some((r) => r.t === 'stage' && r.stage === pl.handed_over)
          ? [TOOLBOX.hand_to_owner!.run(me, { reason: `They say we already agreed to better terms, and we have no record of that. They wrote: ${text.slice(0, 350)}` }).effect ?? {}] : [];
        return mergeDecisions([{ records: inbound }, noted, ...over, settled ? d : mergeDecisions([d, unanswered(engine, event, p, text, now)])]);
      }
      case 'owner_decision': {
        const asked = engine.outbox.approval(s, str(body.ref) ?? '');
        const row = engine.outbox.byKey(s, asked?.idem_key ?? str(body.ref) ?? '');
        // Trying again would not make a record appear, and without one an answer allows nothing.
        if (!row) return { actions: [{ kind: 'notify_owner', subject: 'owner', step: `unknown-request/${event.event_key}`, payload: { note: `I received an answer to a request I never made (${String(body.ref).slice(0, 100)}). I did nothing with it.` } }] };
        const approve = body.approve === true;
        // An answer about anything but the open request changes nothing, except a no that still stops what a yes allowed; commit() tells the owner.
        const takenBack = !approve && asked !== undefined && engine.outbox.canWithdraw(row, asked);
        if (row.kind !== 'ask_owner' && asked?.state !== 'open' && !takenBack) return { approvals: [{ ref: asked?.id ?? '', approve }] };
        const a = JSON.parse(asked?.action ?? row.action) as Action;
        const comment = str(body.comment);
        const tell = (text: string): Rec[] => (crm.prospect(s, a.subject) ? [{ t: 'event', key: `answer/${event.event_key}`, body: { type: 'owner_answer', prospect_id: a.subject, text } }] : []);
        if (row.kind === 'ask_owner' && typeof a.payload.failed_event === 'number') return { failed: [{ seq: a.payload.failed_event, retry: approve }] };
        if (row.kind === 'ask_owner' && typeof a.payload.failed_send === 'number') return { sends: [{ seq: a.payload.failed_send, round: Number(a.payload.round), retry: approve }] };
        if (row.kind === 'ask_owner') return { records: tell(`The owner answered "${String(a.payload.question)}": ${comment ?? (approve ? 'yes' : 'no')}`) };
        if (row.kind === 'honor_quote' && !approve) return { approvals: [{ ref: asked!.id, approve }], records: [{ t: 'event', key: `redraft/${asked!.id}`, body: { type: 'redraft', prospect_id: a.subject, kind: 'place_order', ref: row.idem_key } }] };
        // With a fallback the answer to them is already written, so no agent drafts again.
        return { approvals: [{ ref: asked!.id, approve }], records: approve || a.fallback ? [] : tell(`The owner declined this ${row.kind}: ${JSON.stringify(a.payload)}${comment ? `. Reason: ${comment}` : ''}`) };
      }
      case 'owner_message': {
        const text = str(body.text) ?? '';
        const stated = statedChange(engine, event, body, text, now);
        if (stated) return stated;
        return run(`The owner wrote:\n${text}`, type, null, text).then((d) => mergeDecisions([d, accountFor(engine, event, text, d, now)]));
      }
      case 'order_status': {
        const p = known(body.prospect_id);
        const status = str(body.status) ?? 'unknown';
        if (!engine.outbox.hasOrder(s, p.id)) return { actions: [{ kind: 'notify_owner', subject: p.id, step: event.event_key, payload: { note: `I received order status "${status}" for ${p.name}, but no order was placed. I changed nothing and wrote to nobody.` } }] };
        // The status proves the order exists, even if its confirmation never reached us.
        const stages = [pl.moves.place_order, pl.order_status[status.toLowerCase()]].filter((x) => x !== undefined);
        commitFirst(engine, event, stages.map((stage) => ({ t: 'stage', subject: p.id, stage })));
        return run(`Order status: ${status}.${str(body.note) ? ` Note:\n${quoteOutside(str(body.note)!)}` : ''}`, type, p.id);
      }
      case 'stage_changed':
        // They are further on by now, for example because they wrote: what this stage asked for is out of date.
        if (body.stage !== pl.agreement.stage && known(body.prospect_id).stage !== body.stage) return { actions: [{ kind: 'update_pipeline', subject: String(body.prospect_id), step: `stage/${String(body.stage)}`, payload: { stage: body.stage } }] };
        // The world hears of every stage, also those no agent chose. The step names the stage, so one an agent already reported is not sent twice.
        return run(`This prospect just moved to stage ${String(body.stage)}.`, `${type}:${String(body.stage)}`, known(body.prospect_id).id)
          .then((d) => (body.stage === pl.agreement.stage ? withOrder(engine, event, d, now) : d))
          .then((d) => withFollowUp(engine, event, d, 0, now))
          .then((d) => mergeDecisions([{ actions: [{ kind: 'update_pipeline', subject: String(body.prospect_id), step: `stage/${String(body.stage)}`, payload: { stage: body.stage } }] }, d]));
      case 'follow_up_due': {
        const p = known(body.prospect_id);
        // They answered, or the matter is closed: a planned nudge would be noise.
        if (pl.closed.includes(p.stage) || crm.repliedSince(s, p.id, Number(body.since_event))) return {};
        // The mail this follows has not gone out yet, for example because its wording waits for the owner: look again in a day.
        if (engine.outbox.mailWaiting(s, p.id)) return { records: [{ t: 'timer', key: `${p.id}/wait/${now}`, subject: p.id, dueMs: now + 86_400_000, body: { ...body, since_event: undefined } }] };
        return run(`Follow-up is due.${str(body.reason) ? ` Reason: ${str(body.reason)}` : ''}`, type, p.id).then((d) => withFollowUp(engine, event, d, Number(body.n ?? Infinity), now));
      }
      case 'reopened': {
        const p = known(body.prospect_id);
        const last = crm.thread(s, p.id).findLast((m) => m.from === 'them');
        if (!last) return {};
        const d = await run(`They wrote this and still have no answer:\n${quote(last.body)}`, 'mail_received', p.id, null, needsOutcome(p.id));
        // Second time: a new stage alone is not an answer.
        return answered(d, crm.prospect(s, p.id)!.stage, false) || (!last.body.includes('?') && hasReason(d)) ? d : mergeDecisions([d, unanswered(engine, event, p, last.body, now)]);
      }
      case 'template_declined': {
        const p = known(body.prospect_id);
        if (pl.closed.includes(p.stage) || crm.repliedSince(s, p.id, 0)) return {};
        return run(`The owner declined the wording we wanted to send.${str(body.reason) ? ` Reason: ${str(body.reason)}` : ''} Use another template, or propose different wording.`, type, p.id);
      }
      case 'redraft': {
        const p = known(body.prospect_id);
        if (pl.closed.includes(p.stage)) return {};
        const t = engine.templates.list(s, now).find((x) => x.id === body.template_id && x.state !== 'declined');
        if (t && crm.repliedSince(s, p.id, 0)) return {};
        // A template keeps its words; only the price is filled in again. No agent is needed for that.
        const mail = t && templateMail({ engine, event, now, subject: p.id, ownerText: null }, p, t, { step: String(body.step), redraft_of: undefined });
        if (mail && typeof mail !== 'string') return { actions: [mail] };
        return run(
          body.kind === 'place_order'
            ? 'Their order is out of date because a price changed after they agreed. Nothing was ordered. Tell them the current price and ask if they still want it. Their earlier yes does not cover the new price.'
            : `A mail we had not sent yet is out of date because a price changed. Write it again with the current offer. It said:\n${String(body.old ?? '')}`,
          type, p.id);
      }
      case 'quote_honored': {
        const p = known(body.prospect_id);
        return run(`The owner keeps the price we quoted this customer. They are at stage ${p.stage}: place the order now.`, type, p.id);
      }
      case 'task':
        return run(`Task from the lead agent: ${String(body.task)}`, type, known(body.prospect_id).id);
      case 'owner_answer':
      {
        const p = known(body.prospect_id);
        const d = await run(String(body.text), type, p.id, null, pl.handed_over ? needsOutcome(p.id) : undefined);
        // Asked, answered, and still nothing for them: the owner takes over rather than leave them without a word.
        return !pl.handed_over || answered(d, p.stage) || hasReason(d) || !crm.canMove(s, p.stage, pl.handed_over, now) ? d
          : mergeDecisions([d, TOOLBOX.hand_to_owner!.run({ engine, event, now, subject: p.id, ownerText: null }, { reason: `I had your answer but found no reply I may send. ${String(body.text).slice(0, 400)}` }).effect ?? {}]);
      }
      default:
        return run(type === 'other' ? `An event of a kind we do not know:\n${quoteOutside(JSON.stringify(body))}` : `${type}: ${JSON.stringify(body)}`, type, null);
    }
  };
}

/**
 * Checks the lead's work on an owner message. A price the owner wrote but nobody recorded must not leave the old one
 * going out, so mails that state any price wait for the owner until it is settled. The owner always hears what changed.
 */
function accountFor(engine: Engine, event: StoredEvent, text: string, d: Decision, now: number): Decision {
  const s = event.session_id;
  const changes = d.productChanges ?? [];
  const products = [...new Set(changes.map((c) => c.product_id))].map((id) => changes.filter((c) => c.product_id === id).reduce(applyChange, engine.registry.one(s, 'products', id, now)));
  const waiting = (d.actions ?? []).filter((a) => a.kind === 'change_product');
  const known = [...products, ...engine.registry.current(s, 'products', now).map((p) => p.body)].flatMap((p) => p.prices.map((x) => x.amount));
  const wrote = [...amountsIn(text), ...moneyIn(text).flatMap((m) => (m.amount === null ? [] : [m.amount]))];
  const missed = wrote.length > 0 && (waiting.length > 0 || products.length === 0 || wrote.some((a) => !known.includes(a)));
  const held = engine.registry.current(s, 'rules', now).some((r) => r.id === PRICE_HOLD && r.body.when);
  const hold: Rule | null = missed
    ? { id: PRICE_HOLD, text: 'The owner wrote about a price that is not recorded yet. Mails that state a price wait for the owner.', when: { all: [{ fact: 'contacts_person', operator: 'equal', value: true }, { fact: 'amounts', operator: 'greaterThan', value: 0 }] }, tier: 'wait_for_owner' }
    : held && products.length > 0 ? { id: PRICE_HOLD, text: 'Prices are up to date.' } : null;
  const done = [
    ...products.map((p) => `${p.title} (${p.status}): ${p.prices.map((x) => `${x.id} ${x.amount}`).join(', ')}`),
    ...(d.registryChanges ?? []).filter((c) => c.kind === 'rules').map((c) => `rule: ${(c.body as Rule).text}`),
    ...(d.actions ?? []).filter((a) => a.kind === 'loosen_rule').map((a) => `needs your yes: loosen ${a.subject}`),
    ...waiting.map((a) => `needs your yes: change ${a.subject} to ${JSON.stringify(a.payload!.becomes)}`),
  ];
  const note = [
    done.length ? `Recorded from your message: ${done.join('; ')}.` : 'I recorded no price or rule change from your message.',
    ...(missed && waiting.length ? ['Until you answer, mails that state a price wait.'] : missed ? ['You wrote a price I could not record, so mails that state a price now wait for you. Please send the product, the price name and the amount.'] : []),
  ].join(' ');
  return {
    registryChanges: hold ? [{ kind: 'rules', id: hold.id, body: hold }] : [],
    actions: [{ kind: 'notify_owner', subject: 'owner', step: `receipt/${event.event_key}`, payload: { note } }],
  };
}

/** Prospects are stored before the agent runs, because its context reads them. Repeating this on a retry changes nothing. */
function commitFirst(engine: Engine, event: StoredEvent, recs: Rec[]): void {
  engine.record(event, recs);
}

/**
 * A change the owner states as data needs no model: the price and the rule are in force the moment this is stored.
 * Null when it says nothing we can place without doubt; then the lead agent reads the words.
 */
function statedChange(engine: Engine, event: StoredEvent, body: Body, text: string, now: number): Decision | null {
  const s = event.session_id;
  const stated = (Array.isArray(body.prices) ? body.prices : []) as { words: string; amount: number }[];
  const size = typeof body.min_size === 'number' ? body.min_size : undefined;
  if (!stated.length && size === undefined) return null;
  const active = engine.registry.current(s, 'products', now).map((p) => p.body);
  const product = body.product_id ? active.find((p) => p.id === body.product_id) : active.filter((p) => p.status === 'active').length === 1 ? active.find((p) => p.status === 'active') : undefined;
  if (!product) return null;
  const changes = stated.map((x) => {
    const w = x.words.split(' ').filter(Boolean);
    const fits = product.prices.filter((q) => (w.length ? w.every((t) => q.id.split('-').includes(t)) : product.prices.length === 1 || q.id === 'price'));
    return fits.length === 1 ? { product_id: product.id, price: { id: fits[0]!.id, amount: x.amount } } : null;
  });
  if (changes.some((c) => c === null)) return null;
  const done = changes.flatMap((c) => (c ? [c] : []));
  const becomes = done.reduce(applyChange, product);
  const rule: Rule = { id: `OWNER-${sha256([event.event_key, text]).slice(0, 8)}`, text: text.slice(0, 1000) };
  return {
    productChanges: done,
    registryChanges: [{ kind: 'rules', id: rule.id, body: rule }],
    actions: [
      { kind: 'apply_policy', subject: 'owner', step: event.event_key, payload: { min_price: done[0]?.price.amount ?? becomes.prices[0]!.amount, min_size: size ?? companySizeIn(text) } },
      { kind: 'notify_owner', subject: 'owner', step: `receipt/${event.event_key}`, payload: { note: `Recorded from your message: ${becomes.title}: ${becomes.prices.map((x) => `${x.id} ${x.amount}`).join(', ')}. ${text}` } },
    ],
  };
}
/** "companies with fewer than 20 people" */
const companySizeIn = (text: string): number => Number(/(\d+)\s*(?:\+\s*)?(?:or more\s+)?(?:people|persons|employees|engineers|staff|seats)\b/i.exec(text)?.[1] ?? 0);

/** Someone given to the owner has to hear that from us. */
const toldThem = (d: Decision, handed: string | undefined): boolean =>
  !handed || !(d.records ?? []).some((r) => r.t === 'stage' && r.stage === handed) || (d.actions ?? []).some((a) => a.kind === 'send_mail');

/** Did this mail lead to anything the customer or the owner will notice? */
const answered = (d: Decision, stage: string, byStage = true): boolean =>
  (d.optOuts?.length ?? 0) > 0 || (d.actions ?? []).some((a) => ['send_mail', 'book_call', 'ask_owner'].includes(a.kind)) || (d.records ?? []).some((r) => r.t === 'timer' || (byStage && r.t === 'stage' && r.stage !== stage));
const hasReason = (d: Decision): boolean => (d.records ?? []).some((r) => r.t === 'no_reply');

/** A question nobody could answer goes to the owner; their answer starts the agent again. Otherwise the customer would just hear nothing. */
function unanswered(engine: Engine, event: StoredEvent, p: { id: string; name: string }, text: string, now: number): Decision {
  const o = TOOLBOX.ask_owner!.run({ engine, event, now, subject: p.id, ownerText: null }, { question: `${p.name} wrote and I have no answer I may send. What should I tell them? They wrote: ${text.slice(0, 450)}` });
  return o.effect ?? {};
}

/** A customer who said yes must not be forgotten: if the agent neither ordered nor asked, the order is proposed in their words. The owner still decides. */
function withOrder(engine: Engine, event: StoredEvent, d: Decision, now: number): Decision {
  const p = engine.crm.prospect(event.session_id, String(event.body.prospect_id));
  if (!p || d.actions?.some((a) => a.kind === 'place_order')) return d;
  // Asking the owner whether to order is not an order: only the request for this exact order is. An unknown product is the one real question.
  if (!p.product_id && d.actions?.some((a) => a.kind === 'ask_owner')) return d;
  const words = engine.crm.thread(event.session_id, p.id).filter((m) => m.from === 'them').at(-1)?.body ?? '';
  const ctx = { engine, event, now, subject: p.id, ownerText: null };
  const order = p.product_id
    ? TOOLBOX.place_order!.run(ctx, { product_id: p.product_id, request: `They wrote: ${words.slice(0, 1500)}` })
    : TOOLBOX.ask_owner!.run(ctx, { question: `${p.name} agreed to start, but I do not know which product they mean. Which one should I order? They wrote: ${words.slice(0, 400)}` });
  return order.effect ? mergeDecisions([d, order.effect]) : d;
}

/** After an outreach mail, plans the next nudge from the owner's cadence. */
function withFollowUp(engine: Engine, event: StoredEvent, d: Decision, n: number, now: number): Decision {
  const mail = d.actions?.find((a) => a.kind === 'send_mail');
  const hours = engine.crm.owner(event.session_id, now).follow_up.after_hours[n];
  if (!mail || hours === undefined) return d;
  // Agreed customers are not nudged: only a mail that opened or continued outreach plans another.
  if (event.body.type === 'stage_changed' && mail.step !== 'first') return d;
  return mergeDecisions([d, { records: [{ t: 'timer', key: `${mail.subject}/cadence/${n}`, subject: mail.subject, dueMs: now + hours * 3_600_000, body: { type: 'follow_up_due', prospect_id: mail.subject, n: n + 1 } }] }]);
}
