import type { Action, ActionInput } from './policy/gate.ts';
import { Prices, type Quote } from './policy/prices.ts';
import { explain } from './policy/explain.ts';
import { contactHash, Gate } from './policy/gate.ts';
import { applyChange, PRICE_HOLD, type ProductChange } from './policy/owner-changes.ts';
import type { Templates } from './policy/templates.ts';
import { Registry, type Seed } from './registry/registry.ts';
import type { Kind, Template } from './registry/schemas.ts';
import { Crm, type Rec } from './store/crm.ts';
import { tx, type Db } from './store/db.ts';
import { Events, type Retry, type StoredEvent } from './store/events.ts';
import { Outbox, OWNER_KINDS, type OutboxRow } from './store/outbox.ts';
import { Sessions } from './store/sessions.ts';

/** What handling one event led to. Stored in one transaction with the event itself, or not at all. */
export type Decision = {
  records?: Rec[];
  actions?: ActionInput[];
  optOuts?: string[];
  registryChanges?: { kind: Kind; id: string; body: unknown; effectiveMs?: number }[];
  /** Clear changes to products the owner wrote. They apply on top of each other. */
  productChanges?: ProductChange[];
  /** `ref` is the approval request's own id, never the action's key. */
  approvals?: { ref: string; approve: boolean }[];
  /** The owner's answers about events we gave up on. */
  failed?: { seq: number; retry: boolean }[];
  /** The owner's answers about sends that failed or may have failed. `round` is the question it answers. */
  sends?: { seq: number; round: number; retry: boolean }[];
};
export type Handler = (event: StoredEvent) => Promise<Decision>;

/** Throw these from a service. Any other error counts as "may have happened". */
export class NotSent extends Error {}
export class Refused extends Error {}
/** Nothing in this world can do it. Recorded, and nobody is asked: a yes would change nothing. */
export class NoTool extends Error {}
/** A handler throws this when it has no capacity now; the event waits and keeps its attempts. */
export class Deferred extends Error {
  constructor(readonly waitMs: number, message: string) {
    super(message);
  }
}

/** A handler throws this when trying again by itself is pointless: the event is parked and the owner decides. */
export class GaveUp extends Error {}

export type Service = {
  /** `still` repeats the last check. A service that has to connect first asks it right before the request leaves, and throws NotSent on a no. */
  send(input: { sessionId: string; idemKey: string; action: ActionInput; signal: AbortSignal; still: () => boolean }): Promise<unknown>;
  /** True only if the service itself recognises a repeated idemKey. */
  idempotent: boolean;
  /** The same, when it depends on the run and the kind of action. */
  repeats?(sessionId: string, kind: string): boolean;
  /** Looks up an earlier send by key: its result, or null if it never happened. */
  find?(input: { sessionId: string; idemKey: string; action: ActionInput }): Promise<unknown | null>;
  /**
   * How long after a cut-off send the service guarantees that "not found" means it will never happen. Leave it out when
   * there is no such guarantee: a send can land after we looked, so the owner is asked instead of sending again.
   */
  lookupFinalMs?: number;
};

export type EngineOptions = {
  seed: Seed;
  handler?: (engine: Engine) => Handler;
  services?: Record<string, Service>;
  retry?: Retry;
  /** False while this run may not touch the outside world. What is ready then waits. */
  mayWrite?: (sessionId: string) => boolean;
  /** False while this run's products and rules are still being read. Events then wait, safely stored. */
  mayHandle?: (sessionId: string) => boolean;
  sendTimeoutMs?: number;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
};

const DEFAULT_RETRY: Retry = { maxAttempts: 15, baseMs: 500, capMs: 60_000 };
const canRepeat = (s: Service, row: OutboxRow): boolean => s.idempotent || s.repeats?.(row.session_id, row.kind) === true;
const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class Engine {
  readonly registry: Registry;
  readonly sessions: Sessions;
  readonly events: Events;
  readonly outbox: Outbox;
  readonly crm: Crm;
  readonly prices: Prices;
  readonly templates: Templates;
  private readonly handler: Handler | undefined;
  private readonly services: Record<string, Service>;
  private readonly now: () => number;
  /** Events at the door that are not stored yet. What they say may forbid a send, so nothing leaves meanwhile. */
  private arriving = 0;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;

  constructor(readonly db: Db, private readonly o: EngineOptions) {
    const retry = o.retry ?? DEFAULT_RETRY;
    this.registry = new Registry(db);
    this.prices = new Prices(db, this.registry);
    this.sessions = new Sessions(db, this.registry, o.seed);
    this.events = new Events(db, retry);
    this.crm = new Crm(db, this.registry, this.events);
    const gate = new Gate(db, this.registry);
    this.templates = gate.templates;
    this.outbox = new Outbox(db, gate, retry, (row, a, at) => this.crm.actionDone(row, a, at), (row, a, old) => this.priceChanged(row, a, old),
      (row, a, at) => explain(db, this.registry, this.crm, row, a, at));
    this.services = { registry: this.registryService(), ...o.services };
    this.handler = o.handler?.(this);
    this.now = o.now ?? Date.now;
    // One process owns the database, so anything left half-done belongs to a process that died.
    this.events.recover();
    this.outbox.recover(this.now());
    // A send that was cut off and cannot be looked up will not settle by itself.
    tx(db, () => { for (const row of this.outbox.allUncertain()) if (!this.outbox.timesAsked(row.seq)) this.unsettled(row, row.error ?? 'outcome unknown'); });
  }

  commit(event: StoredEvent, d: Decision): void {
    tx(this.db, () => {
      const now = Math.max(event.virtual_ms, this.sessions.get(event.session_id)!.virtual_ms);
      if (d.records?.length) this.crm.apply(event, d.records, now);
      for (const c of d.optOuts ?? [])
        this.db.prepare('INSERT OR IGNORE INTO opt_out (session_id, contact_hash, source_event) VALUES (?,?,?)').run(event.session_id, contactHash(c), event.seq);
      for (const r of d.registryChanges ?? [])
        this.registry.put(event.session_id, r.kind, r.id, r.body, r.effectiveMs ?? event.virtual_ms, `event:${event.seq}`);
      for (const c of d.productChanges ?? []) this.changeProduct(event.session_id, c, event.virtual_ms, `event:${event.seq}`);
      if (d.productChanges?.length || d.registryChanges?.some((r) => r.kind === 'products')) this.outbox.rejectOutdated(event.session_id);
      const answers = (d.approvals ?? []).map((a) => ({ ref: a.ref, answer: this.decide(event, a.ref, a.approve) }));
      for (const { ref } of answers.filter((a) => a.answer === 'late'))
        this.outbox.enqueue(event.session_id, { kind: 'notify_owner', subject: 'owner', step: `late/${event.event_key}/${ref}`, payload: { note: 'Your no came too late: after your yes this had already been sent, or at least tried, so I could not stop it.' } }, event.seq);
      const old = [
        ...answers.filter((a) => a.answer === 'old').map((a) => a.ref),
        ...(d.failed ?? []).filter((f) => !this.events.resolveFailed(f.seq, f.retry)).map((f) => `event/${f.seq}`),
        ...(d.sends ?? []).filter((x) => !this.outbox.resolveFailed(x.seq, x.round, x.retry)).map((x) => `send/${x.seq}/${x.round}`),
      ];
      for (const ref of old) {
        this.outbox.enqueue(event.session_id, { kind: 'notify_owner', subject: 'owner', step: `old-answer/${event.event_key}/${ref}`, payload: { note: 'Your answer was for an older version of this request, so I did not use it. If it still needs you, a new request is waiting.' } }, event.seq);
      }
      for (const a of d.actions ?? []) this.outbox.enqueue(event.session_id, a, event.seq);
      this.events.done(event.seq);
      if (event.body.type === 'mail_received') this.events.settleEarlier(event);
    });
  }

  private changeProduct(s: string, c: ProductChange, nowMs: number, source: string): void {
    this.registry.put(s, 'products', c.product_id, applyChange(this.registry.one(s, 'products', c.product_id, nowMs), c), nowMs, source);
  }

  private decide(event: StoredEvent, ref: string, approve: boolean): ReturnType<Outbox['decide']> {
    const s = event.session_id;
    const answer = this.outbox.decide(s, ref, approve, event);
    const asked = this.outbox.approval(s, ref);
    if (answer === 'declined' && asked && (JSON.parse(asked.action) as Action).kind === 'approve_template') {
      const id = (JSON.parse(asked.action) as Action).subject;
      for (const who of this.outbox.templateDecided(s, id, false))
        this.events.put(s, `template-declined/${id}/${who}`, { type: 'template_declined', prospect_id: who, reason: event.body.comment }, null, { origin: 'internal' });
    }
    return answer;
  }

  /** Nobody else would notice a given-up event, and its hold keeps stopping mails. So the owner decides: again, or skip. */
  private askAboutFailed(event: StoredEvent, error: string): void {
    const s = event.session_id;
    const b = event.body;
    const p = this.crm.prospect(s, String(b.prospect_id ?? '')) ?? this.crm.byEmail(s, String(b.from ?? ''));
    // The next agent that writes to them must see the mail nobody answered.
    if (p && b.type === 'mail_received') this.crm.apply(event, [{ t: 'inbound', subject: p.id, title: typeof b.subject === 'string' ? b.subject : undefined, body: String(b.body ?? '') }], event.virtual_ms);
    const row = this.db.prepare('SELECT hold, (SELECT COUNT(*) FROM outbox WHERE source_event=event.seq AND kind=\'ask_owner\') asked FROM event WHERE seq=?').get(event.seq) as { hold: string | null; asked: number };
    const held = row.hold === '*' ? ' Until you answer, all mails are on hold.' : row.hold ? ` Until you answer, mails to ${p?.name ?? 'this person'} are on hold.` : '';
    const question =
      `I could not handle this ${String(b.type ?? 'event')}${p ? ` about ${p.name}` : ''} (${error.slice(0, 200)}).${held} ` +
      `Yes: try again. No: skip it; I will do nothing about it. It said: ${String(b.body ?? b.text ?? JSON.stringify(b)).slice(0, 500)}`;
    this.outbox.enqueue(s, { kind: 'ask_owner', subject: p?.id ?? 'owner', step: `failed/${event.event_key}/${row.asked}`, payload: { question, failed_event: event.seq } }, event.seq);
  }

  /**
   * An unsent action used a price that has changed. A mail is written again. An order the customer agreed to at a price we
   * really sent them first goes to the owner, who may honor it; otherwise the customer hears the new price before any order.
   */
  private priceChanged(row: OutboxRow, a: Action, old: Quote[]): void {
    const s = row.session_id;
    if (!this.crm.prospect(s, a.subject)) return;
    const quoted = row.kind === 'place_order' && this.crm.owner(s, this.sessions.get(s)!.virtual_ms).honor_old_quotes ? old.filter((q) => this.outbox.deliveredQuote(s, a.subject, q)) : [];
    const step = `${row.idem_key}/${row.action_hash}`;
    if (quoted.length) this.outbox.enqueue(s, { kind: 'honor_quote', subject: a.subject, step, payload: { quotes: quoted, question: `The customer agreed at ${quoted.map((q) => `$${q.amount} ${q.says}`).join(', ')}, which we sent them. Keep that price for this customer?` } }, row.source_event);
    else this.events.put(s, `redraft/${step}`, { type: 'redraft', prospect_id: a.subject, kind: row.kind, ref: row.idem_key, step: a.step, template_id: a.template_id, old: a.draft ?? a.payload.body ?? a.payload.request }, null, { origin: 'internal' });
  }

  /** Registry changes the owner had to confirm: a looser rule, new wording, an unclear price, or an old quote kept for one customer. Recording the same version twice changes nothing, so a retry is safe. */
  private registryService(): Service {
    return {
      idempotent: true,
      send: async ({ sessionId, idemKey, action }) => {
        if (action.kind === 'honor_quote') {
          tx(this.db, () => {
            for (const q of action.payload!.quotes as Quote[])
              this.db.prepare('INSERT OR IGNORE INTO honored_quote (session_id,subject,product_id,price_id,amount,terms,approved_by) VALUES (?,?,?,?,?,?,?)').run(sessionId, action.subject, q.product_id, q.price_id, q.amount, q.terms, idemKey);
            this.events.put(sessionId, `honored/${idemKey}`, { type: 'quote_honored', prospect_id: action.subject }, null, { origin: 'internal' });
          });
          return { honored: action.subject };
        }
        const now = this.sessions.get(sessionId)!.virtual_ms;
        // Where the owner lets us choose, nobody approved it, and the record must not say so.
        const source = `${this.outbox.byKey(sessionId, idemKey)?.approval_id ? 'approved' : 'allowed'}:${idemKey}`;
        if (action.kind === 'approve_template') {
          const t = action.payload!.template as Template;
          tx(this.db, () => {
            this.registry.put(sessionId, 'templates', t.id, t, now, source);
            this.outbox.templateDecided(sessionId, t.id, true);
          });
          return { approved: t.id };
        }
        if (action.kind === 'change_product') {
          tx(this.db, () => {
            this.changeProduct(sessionId, action.payload!.change as ProductChange, now, source);
            const held = this.registry.current(sessionId, 'rules', now).some((r) => r.id === PRICE_HOLD && r.body.when);
            if (held && this.outbox.changesWaiting(sessionId) === 0) this.registry.put(sessionId, 'rules', PRICE_HOLD, { id: PRICE_HOLD, text: 'Prices are up to date.' }, now, source);
            this.outbox.rejectOutdated(sessionId);
          });
          return { changed: action.subject };
        }
        const rule = action.payload!.rule as { id: string };
        this.registry.put(sessionId, 'rules', rule.id, rule, now, source);
        return { recorded: rule.id };
      },
    };
  }

  /** Stores records ahead of an event's decision. Only for records that are safe to repeat. */
  record(event: StoredEvent, recs: Rec[]): void {
    tx(this.db, () => this.crm.apply(event, recs, event.virtual_ms));
  }

  /** The world's clock moved. Also the moment to look for anyone who wrote and was forgotten. */
  tick(sessionId: string, virtualMs: number | null): void {
    this.sessions.advance(sessionId, virtualMs);
    const s = this.sessions.get(sessionId);
    if (s?.state === 'running') tx(this.db, () => this.crm.reopenForgotten(sessionId, s.virtual_ms));
  }

  private async handleOne(): Promise<boolean> {
    if (!this.handler) return false; // no agents yet: events wait, safely stored
    const s = this.sessions.newest();
    if (s && this.o.mayHandle?.(s.id) === false) return false;
    if (this.crm.timersDue()) tx(this.db, () => this.crm.fireTimers());
    const event = this.events.claim(this.now());
    if (!event) return false;
    try {
      this.commit(event, await this.handler(event));
    } catch (e) {
      if (e instanceof Deferred) {
        this.events.defer(event, this.now() + e.waitMs, e.message);
        this.o.log?.('event deferred', { seq: event.seq, wait_ms: e.waitMs, reason: e.message });
        return true;
      }
      const last = e instanceof GaveUp;
      tx(this.db, () => { if (this.events.fail(event, text(e), this.now(), last)) this.askAboutFailed(event, last ? text(e) : `${event.attempts} tries: ${text(e)}`); });
      this.o.log?.('event failed', { seq: event.seq, attempt: event.attempts, error: text(e) });
    }
    return true;
  }

  /** Runs `store` while no send may start. */
  async receive<T>(store: () => Promise<T>): Promise<T> {
    this.arriving++;
    try { return await store(); } finally { this.arriving--; }
  }

  /** Only one run is open at a time. */
  private blocked(): boolean {
    return this.arriving > 0 || this.closed();
  }
  private closed(): boolean {
    const s = this.sessions.newest();
    return s !== undefined && this.o.mayWrite?.(s.id) === false;
  }

  private async sendOne(): Promise<boolean> {
    if (this.blocked()) return false;
    const c = this.outbox.claim(this.now());
    if (!c) return false;
    const service = this.services[c.service];
    if (!service) {
      this.giveUp(c.row, `no service connected for ${c.service}`);
      return true;
    }
    try {
      const signal = AbortSignal.timeout(this.o.sendTimeoutMs ?? 30_000);
      const input = { sessionId: c.row.session_id, idemKey: c.row.idem_key, action: c.action };
      // An earlier attempt may have landed since we last looked, so look once more before repeating it.
      const landed = c.row.uncertain_at !== null && !canRepeat(service, c.row) && service.find ? await service.find(input) : null;
      this.outbox.done(c.row.seq, landed ?? (await service.send({ ...input, signal, still: () => this.arriving === 0 && this.outbox.stillAllowed(c.row.seq) })));
    } catch (e) {
      if (e instanceof NotSent) this.tryLater(c.row, text(e));
      else if (e instanceof Refused) this.giveUp(c.row, text(e));
      else if (e instanceof NoTool) tx(this.db, () => { this.outbox.dead(c.row.seq, text(e)); this.callFailed(c.row); });
      else tx(this.db, () => { this.outbox.uncertain(c.row, text(e), this.now()); this.unsettled(c.row, text(e)); });
      this.o.log?.('send failed', { seq: c.row.seq, service: c.service, attempt: c.row.attempts, error: text(e) });
    }
    return true;
  }

  private tryLater(row: OutboxRow, error: string): void {
    tx(this.db, () => { if (this.outbox.retryLater(row, error, this.now())) this.askAboutSend(row, error, false); });
  }

  private giveUp(row: OutboxRow, error: string): void {
    tx(this.db, () => { this.outbox.dead(row.seq, error); this.askAboutSend(row, error, false); });
  }

  /** An unknown outcome nobody can look up. The owner decides, except about messages to the owner: those are simply repeated. */
  private unsettled(row: OutboxRow, error: string): void {
    const service = this.services[this.outbox.serviceOf(row)];
    if (service && (canRepeat(service, row) || service.find)) return;
    if (OWNER_KINDS.includes(row.kind)) this.outbox.retryLater(row, error, this.now());
    else this.askAboutSend(row, error, true);
  }

  /** They must not read that a call is booked when it is not, and still need an answer. Call inside a transaction. */
  private callFailed(row: OutboxRow): void {
    if (row.kind !== 'book_call' || !this.outbox.dropMailsWith(row) || this.events.has(row.session_id, `internal/slot-gone/${row.idem_key}`)) return;
    const a = JSON.parse(row.action) as Action;
    this.events.put(row.session_id, `call-failed/${row.idem_key}`, { type: 'owner_answer', prospect_id: a.subject, text: `The call at ${String(a.payload.when)} is not booked, and the owner was told. Your mail about it was not sent. Answer their last mail again, and do not say that a call is booked.` }, null, { origin: 'internal' });
  }

  /** Nobody else would notice a stuck send. A question about a question would go out the same broken way, so those are only logged. */
  private askAboutSend(row: OutboxRow, error: string, maybeDone: boolean): void {
    if (OWNER_KINDS.includes(row.kind)) return;
    this.callFailed(row);
    const a = JSON.parse(row.action) as Action;
    const name = this.crm.prospect(row.session_id, a.subject)?.name ?? a.subject;
    const what = String(a.payload.body ?? a.payload.request ?? a.payload.when ?? JSON.stringify(a.payload)).slice(0, 500);
    const round = this.outbox.timesAsked(row.seq) + 1;
    const question = maybeDone
      ? `I cannot tell whether this ${row.kind} for ${name} went through (${error.slice(0, 200)}). It may have gone out already. Yes: send it again; it could then happen twice. No: leave it as it is. It said: ${what}`
      : `This ${row.kind} for ${name} was not sent (${error.slice(0, 200)}). Yes: try again. No: leave it unsent. It said: ${what}`;
    this.outbox.enqueue(row.session_id, { kind: 'ask_owner', subject: a.subject, step: `send/${row.seq}/${round}`, payload: { question, failed_send: row.seq, round } }, row.source_event);
  }

  /** Settles sends whose outcome is unknown. A service with neither a key nor a lookup is asked about in unsettled(). */
  private async settleOne(): Promise<boolean> {
    if (this.blocked()) return false;
    const settleable = Object.entries(this.services).filter(([, s]) => s.idempotent || s.find || s.repeats);
    for (const [name, service] of settleable) {
      const row = this.outbox.nextUncertain(this.now(), [name], (r) => canRepeat(service, r) || service.find !== undefined);
      if (!row) continue;
      try {
        const found = service.find ? await service.find({ sessionId: row.session_id, idemKey: row.idem_key, action: JSON.parse(row.action) as ActionInput }) : null;
        if (found !== null) this.outbox.done(row.seq, found);
        else if (canRepeat(service, row) || (service.lookupFinalMs !== undefined && this.now() - row.uncertain_at! >= service.lookupFinalMs)) this.tryLater(row, row.error ?? 'outcome unknown');
        else this.stillUnknown(row, row.error ?? 'outcome unknown');
      } catch (e) {
        this.stillUnknown(row, text(e));
      }
      return true;
    }
    return false;
  }

  private stillUnknown(row: OutboxRow, error: string): void {
    tx(this.db, () => { if (this.outbox.lookupFailed(row, error, this.now())) this.askAboutSend(row, error, true); });
  }

  /** Runs everything that is due now. */
  async drain(): Promise<void> {
    while ((await this.handleOne()) || (await this.settleOne()) || (await this.sendOne()));
  }

  start(everyMs = 250): void {
    this.timer ??= setInterval(() => {
      this.running ??= this.drain()
        .catch((e) => this.o.log?.('engine error', { error: text(e) }))
        .finally(() => { this.running = null; });
    }, everyMs);
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    await this.running;
  }

  /** Work that moves by itself is left. What waits for the owner does not count. */
  busy(sessionId: string): boolean {
    const { events: e, outbox: o } = this.counts(sessionId);
    return Boolean(e.pending || e.processing || o.ready || o.sending) || this.crm.timersDue();
  }

  /** Nothing to do, and nothing at the door. */
  quiet(sessionId: string): boolean { return this.arriving === 0 && !this.busy(sessionId); }

  /** Did any event or action newer than these fail, or end with nobody knowing how? A time that was gone and offered anew did not. */
  fellShort(sessionId: string, afterEvent: number, afterAction: number): boolean {
    return this.db.prepare(
      `SELECT 1 FROM event WHERE session_id=?1 AND seq>?2 AND state='dead'
       UNION ALL SELECT 1 FROM outbox o WHERE o.session_id=?1 AND o.seq>?3 AND o.state IN ('dead','uncertain')
         AND NOT EXISTS (SELECT 1 FROM event e WHERE e.session_id=o.session_id AND e.event_key='slot-gone/' || o.idem_key) LIMIT 1`,
    ).get(sessionId, afterEvent, afterAction) !== undefined;
  }

  /** All that is left is sends that wait for the world to open. */
  waitingForWorld(sessionId: string): boolean {
    if (this.closed() && this.o.mayHandle?.(sessionId) === false) return true;
    const { events: e, outbox: o } = this.counts(sessionId);
    return this.closed() && !e.pending && !e.processing && !o.sending && !this.crm.timersDue();
  }

  /** Actions that were wanted but never finished. */
  openActions(sessionId: string): number {
    const { outbox: o } = this.counts(sessionId);
    return (o.ready ?? 0) + (o.sending ?? 0) + (o.uncertain ?? 0) + (o.held ?? 0);
  }

  counts(sessionId: string): { events: Record<string, number>; outbox: Record<string, number> } {
    const by = (table: 'event' | 'outbox') =>
      Object.fromEntries(
        (this.db.prepare(`SELECT state, COUNT(*) n FROM ${table} WHERE session_id=? GROUP BY state`).all(sessionId) as { state: string; n: number }[]).map((r) => [r.state, r.n]),
      );
    return { events: by('event'), outbox: by('outbox') };
  }
}
