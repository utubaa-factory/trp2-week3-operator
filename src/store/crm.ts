import type { Registry } from '../registry/registry.ts';
import type { Owner } from '../registry/schemas.ts';
import type { Db } from './db.ts';
import type { Events, StoredEvent } from './events.ts';

export type Prospect = { id: string; name: string; email: string | null; company: string | null; role: string | null; notes: string | null; stage: string; product_id: string | null };
export type Memory = { id: number; at_ms: number; kind: 'fact' | 'commitment'; body: string; due: string | null; source: string };
export type ThreadItem = { from: 'us' | 'them'; title: string | null; body: string; state: string };

/** What an event taught us. Applied in one transaction with the event's actions. */
export type Rec =
  | { t: 'prospect'; id: string; name: string; email?: string; company?: string; role?: string; notes?: string }
  | { t: 'inbound'; subject: string; title?: string; body: string }
  | { t: 'stage'; subject: string; stage: string; productId?: string }
  | { t: 'memory'; subject: string; kind: 'fact' | 'commitment'; body: string; due?: string; source?: string; replaces?: number }
  | { t: 'forget'; id: number }
  | { t: 'kept'; id: number }
  | { t: 'timer'; key: string; subject: string; dueMs: number; body: Record<string, unknown> }
  | { t: 'event'; key: string; body: Record<string, unknown> };

const norm = (email: string): string => email.trim().toLowerCase();

export class Crm {
  constructor(private readonly db: Db, private readonly registry: Registry, private readonly events: Events) {}

  owner(sessionId: string, nowMs: number): Owner {
    const o = this.registry.current(sessionId, 'owner', nowMs)[0];
    if (!o) throw new Error('registry has no owner entry');
    return o.body;
  }
  prospect(sessionId: string, id: string): Prospect | undefined {
    return this.db.prepare('SELECT id,name,email,company,role,notes,stage,product_id FROM prospect WHERE session_id=? AND id=?').get(sessionId, id) as Prospect | undefined;
  }
  byEmail(sessionId: string, email: string): Prospect | undefined {
    const r = this.db.prepare('SELECT id FROM prospect WHERE session_id=? AND email=?').get(sessionId, norm(email)) as { id: string } | undefined;
    return r && this.prospect(sessionId, r.id);
  }
  stages(sessionId: string): { stage: string; n: number }[] {
    return this.db.prepare('SELECT stage, COUNT(*) n FROM prospect WHERE session_id=? GROUP BY stage').all(sessionId) as { stage: string; n: number }[];
  }
  /** What holds now. Replaced, forgotten and finished entries stay in the table for the record, but no agent sees them. */
  memory(sessionId: string, subject: string): Memory[] {
    return this.db.prepare("SELECT seq AS id, at_ms, kind, body, due, source FROM memory WHERE session_id=? AND subject=? AND state='current' ORDER BY seq").all(sessionId, subject) as Memory[];
  }
  repliedSince(sessionId: string, subject: string, eventSeq: number): boolean {
    return this.db.prepare('SELECT 1 FROM inbound WHERE session_id=? AND subject=? AND event_seq>?').get(sessionId, subject, eventSeq) !== undefined;
  }
  wrote(sessionId: string, subject: string): boolean {
    return this.db.prepare("SELECT 1 FROM outbox WHERE session_id=? AND contact_hash IS NOT NULL AND kind='send_mail' AND json_extract(action,'$.subject')=? AND state NOT IN ('blocked','declined','stale')").get(sessionId, subject) !== undefined;
  }
  /** Outbound text comes from the outbox itself, so there is no second copy to disagree with. */
  thread(sessionId: string, subject: string): ThreadItem[] {
    return this.db
      .prepare(
        `SELECT 'them' AS "from", title, body, 'received' AS state, event_seq AS at, 0 AS o FROM inbound WHERE session_id=?1 AND subject=?2
         UNION ALL
         SELECT 'us', json_extract(action,'$.payload.subject'), json_extract(action,'$.payload.body'), state, COALESCE(source_event,0), 1
           FROM outbox WHERE session_id=?1 AND kind='send_mail' AND json_extract(action,'$.subject')=?2 AND state NOT IN ('blocked','declined','stale')
         ORDER BY at, o`,
      )
      .all(sessionId, subject) as ThreadItem[];
  }

  canMove(s: string, from: string, to: string, nowMs: number): boolean {
    const pl = this.owner(s, nowMs).pipeline;
    if (pl.closed.includes(from)) return to === pl.opted_out;
    return pl.stages.indexOf(to) > pl.stages.indexOf(from) && (pl.from[to]?.includes(from) ?? true);
  }

  /** Only along the owner's pipeline; anything else is ignored. Call inside a transaction. */
  setStage(s: string, subject: string, stage: string, nowMs: number, productId?: string): void {
    const { closed } = this.owner(s, nowMs).pipeline;
    const p = this.prospect(s, subject);
    if (!p) throw new Error(`unknown prospect ${subject}`);
    if (productId) this.db.prepare('UPDATE prospect SET product_id=? WHERE session_id=? AND id=?').run(productId, s, p.id);
    if (!this.canMove(s, p.stage, stage, nowMs)) return;
    this.db.prepare('UPDATE prospect SET stage=? WHERE session_id=? AND id=?').run(stage, s, p.id);
    if (closed.includes(stage)) this.db.prepare("UPDATE timer SET state='cancelled' WHERE session_id=? AND subject=? AND state='waiting'").run(s, p.id);
    this.events.put(s, `stage/${p.id}/${stage}`, { type: 'stage_changed', prospect_id: p.id, stage }, null, { origin: 'internal' });
  }

  /** An action really happened: move its prospect. Call inside a transaction. */
  actionDone(s: string, kind: string, subject: string, nowMs: number): void {
    const stage = this.owner(s, nowMs).pipeline.moves[kind];
    if (stage && this.prospect(s, subject)) this.setStage(s, subject, stage, nowMs);
  }

  /** Call inside a transaction. */
  apply(e: StoredEvent, recs: Rec[], nowMs: number): void {
    const s = e.session_id;
    const owner = this.owner(s, nowMs);
    for (const r of recs) {
      switch (r.t) {
        case 'prospect':
          this.db
            .prepare('INSERT INTO prospect (session_id,id,name,email,company,role,notes,stage) VALUES (?,?,?,?,?,?,?,?) ON CONFLICT DO NOTHING')
            .run(s, r.id, r.name, r.email ? norm(r.email) : null, r.company ?? null, r.role ?? null, r.notes ?? null, owner.pipeline.stages[0]!);
          break;
        case 'inbound':
          this.db.prepare('INSERT INTO inbound (event_seq,session_id,subject,title,body) VALUES (?,?,?,?,?)').run(e.seq, s, r.subject, r.title ?? null, r.body);
          break;
        case 'stage':
          this.setStage(s, r.subject, r.stage, nowMs, r.productId);
          break;
        case 'memory':
          this.remember(e, r, nowMs);
          break;
        case 'forget': // the words go; that something was forgotten, and when it was learned, stays
          this.db.prepare("UPDATE memory SET state='forgotten', body='forgotten ' || seq, due=NULL WHERE session_id=? AND seq=?").run(s, r.id);
          break;
        case 'kept':
          this.db.prepare("UPDATE memory SET state='done' WHERE session_id=? AND seq=? AND state='current'").run(s, r.id);
          break;
        case 'timer':
          this.db.prepare('INSERT INTO timer (session_id,key,subject,due_ms,body,source_event) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING').run(s, r.key, r.subject, r.dueMs, JSON.stringify(r.body), e.seq);
          break;
        case 'event':
          this.events.put(s, r.key, r.body, null, { origin: 'internal' });
      }
    }
  }

  private remember(e: StoredEvent, r: Extract<Rec, { t: 'memory' }>, nowMs: number): void {
    const s = e.session_id;
    const same = this.db.prepare('SELECT seq, state FROM memory WHERE session_id=? AND subject=? AND kind=? AND body=?').get(s, r.subject, r.kind, r.body) as { seq: number; state: string } | undefined;
    // An old entry that is true again comes back with its new source and time.
    if (same && same.state !== 'current') this.db.prepare("UPDATE memory SET state='current', replaced_by=NULL, due=?, source=?, source_event=?, at_ms=? WHERE seq=?").run(r.due ?? null, r.source ?? 'unknown', e.seq, nowMs, same.seq);
    const seq = same?.seq ?? this.db.prepare('INSERT INTO memory (session_id,subject,kind,body,due,source,source_event,at_ms) VALUES (?,?,?,?,?,?,?,?)').run(s, r.subject, r.kind, r.body, r.due ?? null, r.source ?? 'unknown', e.seq, nowMs).lastInsertRowid;
    if (r.replaces !== undefined && r.replaces !== Number(seq)) this.db.prepare("UPDATE memory SET state='replaced', replaced_by=? WHERE session_id=? AND seq=? AND state='current'").run(seq, s, r.replaces);
  }

  timersDue(): boolean {
    return this.db.prepare("SELECT 1 FROM timer t JOIN session s ON s.id=t.session_id WHERE t.state='waiting' AND t.due_ms<=s.virtual_ms AND s.state='running' LIMIT 1").get() !== undefined;
  }

  /** Turns due timers into events. Call inside a transaction. */
  fireTimers(): void {
    const due = this.db
      .prepare("SELECT t.* FROM timer t JOIN session s ON s.id=t.session_id WHERE t.state='waiting' AND t.due_ms<=s.virtual_ms AND s.state='running' ORDER BY t.due_ms")
      .all() as { session_id: string; key: string; body: string; source_event: number }[];
    for (const t of due) {
      this.events.put(t.session_id, `timer/${t.key}`, { ...(JSON.parse(t.body) as object), since_event: t.source_event }, null, { origin: 'internal' });
      this.db.prepare("UPDATE timer SET state='fired' WHERE session_id=? AND key=?").run(t.session_id, t.key);
    }
  }
}
