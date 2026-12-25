import { stated } from '../policy/agreement.ts';
import type { Registry } from '../registry/registry.ts';
import type { Owner } from '../registry/schemas.ts';
import type { Db } from './db.ts';
import type { Events, StoredEvent } from './events.ts';

export type Prospect = { id: string; name: string; email: string | null; company: string | null; role: string | null; notes: string | null; stage: string; product_id: string | null };
export type Memory = { id: number; at_ms: number; kind: 'fact' | 'commitment'; body: string; due: string | null; source: string };
export type Forecast = { subject: string; stage: string; target: string; p: number; made_ms: number; due_ms: number; outcome: number | null; scored_ms: number | null };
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
  /** Their mail needs no answer from us, and why. */
  | { t: 'no_reply'; subject: string; reason: string }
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

  /** Others at the same company. */
  colleagues(s: string, p: Pick<Prospect, 'id' | 'company'>): Prospect[] {
    if (!p.company) return [];
    return (this.db.prepare('SELECT id FROM prospect WHERE session_id=? AND company=? AND id<>?').all(s, p.company, p.id) as { id: string }[]).map((r) => this.prospect(s, r.id)!);
  }
  /** When the owner can take a call, by the world's own names; null if we do not know. */
  openSlots(s: string): string[] | null {
    const { slots } = (this.db.prepare('SELECT slots FROM world_run WHERE session_id=?').get(s) ?? {}) as { slots?: string | null };
    if (!slots) return null;
    const ours = (this.db.prepare("SELECT json_extract(result,'$.args') a, json_extract(action,'$.payload.when') w FROM outbox WHERE session_id=? AND kind='book_call' AND state NOT IN ('blocked','declined','stale','dead')").all(s) as { a: string | null; w: string }[]).map((r) => `${r.w} ${r.a ?? ''}`);
    const { now, start } = this.db.prepare('SELECT s.virtual_ms now, (SELECT MIN(e.virtual_ms) FROM event e WHERE e.session_id=s.id) start FROM session s WHERE s.id=?').get(s) as { now: number; start: number | null };
    const today = Math.floor((now - (start ?? now)) / 86_400_000);
    const past = (x: string): boolean => {
      const date = /\d{4}-\d{2}-\d{2}/.test(x) ? Date.parse(x) : NaN;
      const day = /(?:^|[^a-z])d(\d+)(?!\d)/i.exec(x)?.[1];
      return Number.isNaN(date) ? day !== undefined && Number(day) < today : date < now;
    };
    return (JSON.parse(slots) as string[]).filter((x) => !past(x) && !ours.some((o) => o.includes(x)));
  }

  canMove(s: string, from: string, to: string, nowMs: number): boolean {
    const pl = this.owner(s, nowMs).pipeline;
    if (pl.closed.includes(from)) return to === pl.opted_out || (from !== pl.opted_out && pl.from[to]?.includes(from) === true);
    // The owner can take someone over at any open stage, and give them back.
    if (pl.handed_over && [from, to].includes(pl.handed_over)) return from !== to && (pl.from[to]?.includes(from) ?? pl.closed.includes(to));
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
    this.forecast(s, p.id, stage, nowMs);
    this.events.put(s, `stage/${p.id}/${stage}`, { type: 'stage_changed', prospect_id: p.id, stage }, null, { origin: 'internal' });
  }

  /** Scores what this move settles, then writes down the chance for the new stage: the prior, moved by the outcomes so far. */
  private forecast(s: string, subject: string, stage: string, nowMs: number): void {
    const { forecasts: f, pipeline } = this.owner(s, nowMs);
    if (!f) return;
    this.scoreOverdue(s, nowMs);
    if (stage === f.target || pipeline.closed.includes(stage))
      this.db.prepare('UPDATE forecast SET outcome=?, scored_ms=? WHERE session_id=? AND subject=? AND outcome IS NULL').run(Number(stage === f.target), nowMs, s, subject);
    const prior = f.prior[stage];
    if (prior === undefined) return;
    const seen = this.db.prepare('SELECT COUNT(*) n, COALESCE(SUM(outcome),0) hits FROM forecast WHERE session_id=? AND stage=? AND target=? AND outcome IS NOT NULL').get(s, stage, f.target) as { n: number; hits: number };
    this.db.prepare('INSERT OR IGNORE INTO forecast (session_id,subject,stage,target,p,made_ms,due_ms) VALUES (?,?,?,?,?,?,?)')
      .run(s, subject, stage, f.target, (prior * f.prior_weight + seen.hits) / (f.prior_weight + seen.n), nowMs, nowMs + f.within_days * 86_400_000);
  }
  private scoreOverdue(s: string, nowMs: number): void {
    this.db.prepare('UPDATE forecast SET outcome=0, scored_ms=due_ms WHERE session_id=? AND outcome IS NULL AND due_ms<?').run(s, nowMs);
  }
  /** Every forecast with its outcome. `brier` is the mean squared error: 0 is perfect, always saying 50% gives 0.25. */
  forecasts(s: string, nowMs: number): { list: Forecast[]; open: number; scored: number; brier: number | null } {
    this.scoreOverdue(s, nowMs);
    const list = this.db.prepare('SELECT subject,stage,target,p,made_ms,due_ms,outcome,scored_ms FROM forecast WHERE session_id=? ORDER BY made_ms, rowid').all(s) as Forecast[];
    const done = list.filter((x) => x.outcome !== null);
    return { list, open: list.length - done.length, scored: done.length, brier: done.length ? done.reduce((n, x) => n + (x.p - x.outcome!) ** 2, 0) / done.length : null };
  }

  /** An action really happened: move its prospect. Call inside a transaction. */
  actionDone(row: { session_id: string; kind: string; source_event: number | null }, a: { subject: string; payload: Record<string, unknown> }, nowMs: number): void {
    const s = row.session_id;
    if (!this.prospect(s, a.subject)) return;
    const stage = this.owner(s, nowMs).pipeline.moves[row.kind];
    if (stage) this.setStage(s, a.subject, stage, nowMs);
    if (row.kind === 'send_mail') this.keepPromises(s, row.source_event, a.subject, String(a.payload.body ?? ''), nowMs);
  }

  /** What our mail promised is remembered even if the agent forgot to record it. If it recorded as many promises itself, its words stand. */
  private keepPromises(s: string, event: number | null, subject: string, body: string, nowMs: number): void {
    if (event === null) return;
    const made = stated(body, this.owner(s, nowMs).promises);
    const { n } = this.db.prepare("SELECT COUNT(*) n FROM memory WHERE session_id=? AND subject=? AND kind='commitment' AND source_event=?").get(s, subject, event) as { n: number };
    if (n >= made.length) return;
    for (const words of made) this.remember({ session_id: s, seq: event }, { t: 'memory', subject, kind: 'commitment', body: words.slice(0, 300), source: 'our own mail' }, nowMs);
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
          this.db.prepare('INSERT INTO inbound (event_seq,session_id,subject,title,body) VALUES (?,?,?,?,?) ON CONFLICT DO NOTHING').run(e.seq, s, r.subject, r.title ?? null, r.body);
          break;
        case 'stage':
          this.setStage(s, r.subject, r.stage, nowMs, r.productId);
          break;
        case 'memory':
          this.remember(e, r, nowMs);
          break;
        case 'forget':
          this.forget(s, r.id);
          break;
        case 'kept':
          this.db.prepare("UPDATE memory SET state='done' WHERE session_id=? AND seq=? AND state='current'").run(s, r.id);
          break;
        case 'timer':
          this.db.prepare('INSERT INTO timer (session_id,key,subject,due_ms,body,source_event) VALUES (?,?,?,?,?,?) ON CONFLICT DO NOTHING').run(s, r.key, r.subject, r.dueMs, JSON.stringify(r.body), e.seq);
          break;
        case 'no_reply':
          this.db.prepare('INSERT INTO no_reply (event_seq,session_id,subject,reason) VALUES (?,?,?,?) ON CONFLICT DO UPDATE SET reason=excluded.reason').run(e.seq, s, r.subject, r.reason);
          break;
        case 'event':
          this.events.put(s, r.key, r.body, null, { origin: 'internal' });
      }
    }
  }

  /**
   * The words go from this entry, from the older versions it replaced, and from what they came from: that whole mail, or the
   * notes of the prospect list. That something was forgotten, and when it was learned, stays.
   */
  private forget(s: string, id: number): void {
    for (const older of this.db.prepare("SELECT seq FROM memory WHERE session_id=? AND replaced_by=? AND state='replaced'").all(s, id) as { seq: number }[]) this.forget(s, older.seq);
    const m = this.db.prepare('SELECT subject, source_event FROM memory WHERE session_id=? AND seq=?').get(s, id) as { subject: string; source_event: number } | undefined;
    if (!m) return;
    this.db.prepare("UPDATE memory SET state='forgotten', body='forgotten ' || seq, due=NULL WHERE session_id=? AND seq=?").run(s, id);
    this.db.prepare("UPDATE inbound SET title=NULL, body='(removed at their request)' WHERE session_id=? AND event_seq=? AND subject=?").run(s, m.source_event, m.subject);
    this.db.prepare("UPDATE prospect SET notes=NULL WHERE session_id=? AND id=? AND EXISTS (SELECT 1 FROM event WHERE seq=? AND json_extract(body,'$.type')='prospect_added')").run(s, m.subject, m.source_event);
  }

  private remember(e: { session_id: string; seq: number }, r: Extract<Rec, { t: 'memory' }>, nowMs: number): void {
    const s = e.session_id;
    const same = this.db.prepare('SELECT seq, state FROM memory WHERE session_id=? AND subject=? AND kind=? AND body=?').get(s, r.subject, r.kind, r.body) as { seq: number; state: string } | undefined;
    // An old entry that is true again comes back with its new source and time.
    if (same && same.state !== 'current') this.db.prepare("UPDATE memory SET state='current', replaced_by=NULL, due=?, source=?, source_event=?, at_ms=? WHERE seq=?").run(r.due ?? null, r.source ?? 'unknown', e.seq, nowMs, same.seq);
    const seq = same?.seq ?? this.db.prepare('INSERT INTO memory (session_id,subject,kind,body,due,source,source_event,at_ms) VALUES (?,?,?,?,?,?,?,?)').run(s, r.subject, r.kind, r.body, r.due ?? null, r.source ?? 'unknown', e.seq, nowMs).lastInsertRowid;
    if (r.replaces !== undefined && r.replaces !== Number(seq)) this.db.prepare("UPDATE memory SET state='replaced', replaced_by=? WHERE session_id=? AND seq=? AND state='current'").run(seq, s, r.replaces);
  }

  /**
   * People who wrote last and for whom nothing exists: no reply on its way or sent, no question to the owner, no work or
   * timer waiting, and no saved reason to stay quiet. Each such mail is put back in line once; if that also leads to
   * nothing, the handler asks the owner. Call inside a transaction.
   */
  reopenForgotten(s: string, nowMs: number): void {
    const { opted_out } = this.owner(s, nowMs).pipeline;
    const rows = this.db
      .prepare(
        `SELECT p.id, i.seq FROM prospect p JOIN (SELECT subject, MAX(event_seq) seq FROM inbound WHERE session_id=?1 GROUP BY subject) i ON i.subject=p.id
         WHERE p.session_id=?1 AND p.stage<>?2
           AND NOT EXISTS (SELECT 1 FROM outbox o WHERE o.session_id=?1 AND o.source_event>=i.seq AND json_extract(o.action,'$.subject')=p.id
             AND o.kind IN ('send_mail','book_call','place_order','ask_owner') AND o.state NOT IN ('blocked','declined','stale','dead'))
           AND NOT EXISTS (SELECT 1 FROM event e WHERE e.session_id=?1 AND e.lane IN (p.id, p.email) AND e.state IN ('pending','processing'))
           AND NOT EXISTS (SELECT 1 FROM timer t WHERE t.session_id=?1 AND t.subject=p.id AND t.state='waiting')
           AND NOT EXISTS (SELECT 1 FROM no_reply n WHERE n.session_id=?1 AND n.subject=p.id AND n.event_seq>=i.seq)`,
      )
      .all(s, opted_out) as { id: string; seq: number }[];
    for (const r of rows) this.events.put(s, `reopened/${r.seq}`, { type: 'reopened', prospect_id: r.id }, null, { origin: 'internal' });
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
