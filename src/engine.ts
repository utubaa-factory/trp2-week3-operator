import type { ActionInput } from './policy/gate.ts';
import { contactHash, Gate } from './policy/gate.ts';
import { Registry, type Seed } from './registry/registry.ts';
import type { Kind } from './registry/schemas.ts';
import { Crm, type Rec } from './store/crm.ts';
import { tx, type Db } from './store/db.ts';
import { Events, type Retry, type StoredEvent } from './store/events.ts';
import { Outbox } from './store/outbox.ts';
import { Sessions } from './store/sessions.ts';

/** What handling one event led to. Stored in one transaction with the event itself, or not at all. */
export type Decision = {
  records?: Rec[];
  actions?: ActionInput[];
  optOuts?: string[];
  registryChanges?: { kind: Kind; id: string; body: unknown; effectiveMs?: number }[];
  approvals?: { idemKey: string; approve: boolean }[];
};
export type Handler = (event: StoredEvent) => Promise<Decision>;

/** Throw these from a service. Any other error counts as "may have happened". */
export class NotSent extends Error {}
export class Refused extends Error {}
/** A handler throws this when it has no capacity now; the event waits and keeps its attempts. */
export class Deferred extends Error {
  constructor(readonly waitMs: number, message: string) {
    super(message);
  }
}

export type Service = {
  send(input: { sessionId: string; idemKey: string; action: ActionInput; signal: AbortSignal }): Promise<unknown>;
  /** True only if the service itself recognises a repeated idemKey. */
  idempotent: boolean;
  /** Looks up an earlier send by key: its result, or null if it never happened. */
  find?(input: { sessionId: string; idemKey: string; action: ActionInput }): Promise<unknown | null>;
};

export type EngineOptions = {
  seed: Seed;
  handler?: (engine: Engine) => Handler;
  services?: Record<string, Service>;
  retry?: Retry;
  sendTimeoutMs?: number;
  now?: () => number;
  log?: (msg: string, extra?: Record<string, unknown>) => void;
};

const DEFAULT_RETRY: Retry = { maxAttempts: 15, baseMs: 500, capMs: 60_000 };
const text = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export class Engine {
  readonly registry: Registry;
  readonly sessions: Sessions;
  readonly events: Events;
  readonly outbox: Outbox;
  readonly crm: Crm;
  private readonly handler: Handler | undefined;
  private readonly services: Record<string, Service>;
  private readonly now: () => number;
  private timer: NodeJS.Timeout | undefined;
  private running: Promise<void> | null = null;

  constructor(readonly db: Db, private readonly o: EngineOptions) {
    const retry = o.retry ?? DEFAULT_RETRY;
    this.registry = new Registry(db);
    this.sessions = new Sessions(db, this.registry, o.seed);
    this.events = new Events(db, retry);
    this.crm = new Crm(db, this.registry, this.events);
    this.outbox = new Outbox(db, new Gate(db, this.registry), retry, (row, a, at) => this.crm.actionDone(row.session_id, row.kind, a.subject, at));
    this.services = { registry: this.registryService(), ...o.services };
    this.handler = o.handler?.(this);
    this.now = o.now ?? Date.now;
    // One process owns the database, so anything left half-done belongs to a process that died.
    this.events.recover();
    this.outbox.recover();
  }

  commit(event: StoredEvent, d: Decision): void {
    tx(this.db, () => {
      const now = Math.max(event.virtual_ms, this.sessions.get(event.session_id)!.virtual_ms);
      if (d.records?.length) this.crm.apply(event, d.records, now);
      for (const c of d.optOuts ?? [])
        this.db.prepare('INSERT OR IGNORE INTO opt_out (session_id, contact_hash, source_event) VALUES (?,?,?)').run(event.session_id, contactHash(c), event.seq);
      for (const r of d.registryChanges ?? [])
        this.registry.put(event.session_id, r.kind, r.id, r.body, r.effectiveMs ?? event.virtual_ms, `event:${event.seq}`);
      for (const a of d.approvals ?? []) this.outbox.decide(event.session_id, a.idemKey, a.approve);
      for (const a of d.actions ?? []) this.outbox.enqueue(event.session_id, a, event.seq);
      this.events.done(event.seq);
    });
  }

  /** Rule changes the owner had to confirm. Recording the same version twice changes nothing, so a retry is safe. */
  private registryService(): Service {
    return {
      idempotent: true,
      send: async ({ sessionId, idemKey, action }) => {
        const rule = action.payload!.rule as { id: string };
        this.registry.put(sessionId, 'rules', rule.id, rule, this.sessions.get(sessionId)!.virtual_ms, `approved:${idemKey}`);
        return { recorded: rule.id };
      },
    };
  }

  /** Stores records ahead of an event's decision. Only for records that are safe to repeat. */
  record(event: StoredEvent, recs: Rec[]): void {
    tx(this.db, () => this.crm.apply(event, recs, event.virtual_ms));
  }

  private async handleOne(): Promise<boolean> {
    if (!this.handler) return false; // no agents yet: events wait, safely stored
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
      this.events.fail(event, text(e), this.now());
      this.o.log?.('event failed', { seq: event.seq, attempt: event.attempts, error: text(e) });
    }
    return true;
  }

  private async sendOne(): Promise<boolean> {
    const c = this.outbox.claim(this.now());
    if (!c) return false;
    const service = this.services[c.service];
    if (!service) {
      this.outbox.dead(c.row.seq, `no service connected for ${c.service}`);
      return true;
    }
    try {
      const signal = AbortSignal.timeout(this.o.sendTimeoutMs ?? 30_000);
      this.outbox.done(c.row.seq, await service.send({ sessionId: c.row.session_id, idemKey: c.row.idem_key, action: c.action, signal }));
    } catch (e) {
      if (e instanceof NotSent) this.outbox.retryLater(c.row, text(e), this.now());
      else if (e instanceof Refused) this.outbox.dead(c.row.seq, text(e));
      else this.outbox.uncertain(c.row, text(e), this.now());
      this.o.log?.('send failed', { seq: c.row.seq, service: c.service, attempt: c.row.attempts, error: text(e) });
    }
    return true;
  }

  /** Settles sends whose outcome is unknown. A service with neither a key nor a lookup leaves the row for the owner. */
  private async settleOne(): Promise<boolean> {
    const settleable = Object.entries(this.services).filter(([, s]) => s.idempotent || s.find);
    for (const [name, service] of settleable) {
      const row = this.outbox.nextUncertain(this.now(), [name]);
      if (!row) continue;
      try {
        const found = service.find ? await service.find({ sessionId: row.session_id, idemKey: row.idem_key, action: JSON.parse(row.action) as ActionInput }) : null;
        if (found !== null) this.outbox.done(row.seq, found);
        else this.outbox.retryLater(row, row.error ?? 'outcome unknown', this.now());
      } catch (e) {
        this.outbox.uncertain(row, text(e), this.now());
      }
      return true;
    }
    return false;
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

  counts(sessionId: string): { events: Record<string, number>; outbox: Record<string, number> } {
    const by = (table: 'event' | 'outbox') =>
      Object.fromEntries(
        (this.db.prepare(`SELECT state, COUNT(*) n FROM ${table} WHERE session_id=? GROUP BY state`).all(sessionId) as { state: string; n: number }[]).map((r) => [r.state, r.n]),
      );
    return { events: by('event'), outbox: by('outbox') };
  }
}
