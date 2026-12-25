import { sha256 } from '../hash.ts';
import { tx, type Db } from './db.ts';

export type StoredEvent = { seq: number; session_id: string; event_key: string; body: Record<string, unknown>; virtual_ms: number; attempts: number; origin: 'external' | 'internal' };
export type Retry = { maxAttempts: number; baseMs: number; capMs: number };
export const backoff = (r: Retry, attempt: number): number => Math.min(r.capMs, r.baseMs * 2 ** (attempt - 1));

export class Events {
  constructor(private readonly db: Db, private readonly retry: Retry) {}

  has(sessionId: string, key: string): boolean {
    return this.db.prepare('SELECT 1 FROM event WHERE session_id=? AND event_key=?').get(sessionId, key) !== undefined;
  }
  /** The number of the event stored last. */
  newest(): number {
    return (this.db.prepare('SELECT COALESCE(MAX(seq),0) n FROM event').get() as { n: number }).n;
  }

  /** Durable once this returns. A repeated key keeps the first copy, even if the repeat's content differs. */
  ingest(sessionId: string, key: string, body: unknown, virtualMs: number | null, o: { hold?: string | null; origin?: 'external' | 'internal' } = {}): void {
    tx(this.db, () => this.put(sessionId, key, body, virtualMs, o));
  }

  /** Who an event is about: their address where we know it, so mail, timers and answers about one person share one lane. */
  private laneOf(sessionId: string, body: unknown): string | null {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const p = (b.prospect && typeof b.prospect === 'object' ? b.prospect : {}) as Record<string, unknown>;
    const address = [b.from, p.email].find((x) => typeof x === 'string' && x.trim() !== '') as string | undefined;
    if (address) return address.trim().toLowerCase();
    const asked = typeof b.ref === 'string'
      ? (this.db.prepare("SELECT json_extract(o.action,'$.subject') id FROM outbox o LEFT JOIN approval a ON a.session_id=o.session_id AND a.idem_key=o.idem_key WHERE o.session_id=? AND (a.id=? OR o.idem_key=?) LIMIT 1").get(sessionId, b.ref, b.ref) as { id: string } | undefined)?.id
      : undefined;
    const id = b.prospect_id ?? p.id ?? asked;
    if (id === undefined || id === null) return null;
    const known = this.db.prepare('SELECT email FROM prospect WHERE session_id=? AND id=?').get(sessionId, String(id)) as { email: string | null } | undefined;
    return known?.email ?? String(id);
  }

  /** Same as ingest, for use inside a transaction. The two origins have separate keys, so neither can block the other. */
  put(sessionId: string, eventKey: string, body: unknown, virtualMs: number | null, o: { hold?: string | null; origin?: 'external' | 'internal' } = {}): void {
    const hash = sha256(body);
    const origin = o.origin ?? 'external';
    const key = origin === 'internal' ? `internal/${eventKey}` : eventKey.replace(/^internal\//, 'external/internal/');
      if (virtualMs !== null) this.db.prepare('UPDATE session SET virtual_ms=MAX(virtual_ms,?) WHERE id=?').run(virtualMs, sessionId);
      this.db
        .prepare(
          `INSERT INTO event (session_id, event_key, body, body_hash, origin, hold, lane, virtual_ms)
           VALUES (?,?,?,?,?,?,?,COALESCE(?, (SELECT virtual_ms FROM session WHERE id=?)))
           ON CONFLICT (session_id, event_key) DO UPDATE SET
             copies=copies+1, conflicting_copies=conflicting_copies+(body_hash<>excluded.body_hash)`,
        )
        .run(sessionId, key, JSON.stringify(body), hash, origin, o.hold ?? null, this.laneOf(sessionId, body), virtualMs, sessionId);
  }

  /** The oldest event that is due. An event waits for every earlier unfinished one about the same person. */
  claim(now: number): StoredEvent | null {
    const row = this.db
      .prepare(
        `UPDATE event SET state='processing', attempts=attempts+1 WHERE seq=(
           SELECT e.seq FROM event e JOIN session s ON s.id=e.session_id
           WHERE e.state='pending' AND e.next_at<=? AND s.state='running'
             AND NOT EXISTS (SELECT 1 FROM event p WHERE p.session_id=e.session_id AND p.lane=e.lane AND p.seq<e.seq AND p.state IN ('pending','processing'))
           ORDER BY e.seq LIMIT 1)
         RETURNING seq, session_id, event_key, body, virtual_ms, attempts, origin`,
      )
      .get(now) as (Omit<StoredEvent, 'body'> & { body: string }) | undefined;
    return row ? { ...row, body: JSON.parse(row.body) as Record<string, unknown> } : null;
  }

  /** Call inside the transaction that stores the event's decisions. */
  done(seq: number): void {
    this.db.prepare("UPDATE event SET state='done', error=NULL WHERE seq=?").run(seq);
  }

  /** True when this was the last try. A given-up event keeps its hold until the owner answers. */
  fail(e: StoredEvent, error: string, now: number, last = false): boolean {
    const dead = last || e.attempts >= this.retry.maxAttempts;
    this.db
      .prepare('UPDATE event SET state=?, next_at=?, error=? WHERE seq=?')
      .run(dead ? 'dead' : 'pending', now + backoff(this.retry, e.attempts), error, e.seq);
    return dead;
  }

  /** No capacity right now (for example every free model is at its limit): wait without using up an attempt. */
  defer(e: StoredEvent, untilMs: number, reason: string): void {
    this.db.prepare("UPDATE event SET state='pending', attempts=attempts-1, next_at=?, error=? WHERE seq=?").run(untilMs, reason, e.seq);
  }

  /** The owner's answer about a given-up event: try again from the start, or leave it. False if it is not given up (any more). */
  resolveFailed(seq: number, retry: boolean): boolean {
    const sql = retry ? "UPDATE event SET state='pending', attempts=0, next_at=0 WHERE seq=? AND state='dead'" : "UPDATE event SET state='done', error='skipped by the owner: ' || COALESCE(error,'') WHERE seq=? AND state='dead'";
    const found = this.db.prepare(sql).run(seq).changes === 1;
    // Saved turns are replayed after a crash. After a yes the models must be asked anew; the old turns stay for the record.
    if (found && retry) this.db.prepare("UPDATE step SET input_hash=input_hash || '/' || seq WHERE event_seq=?").run(seq);
    return found;
  }

  /** A later mail from the same person was handled with the given-up one in view, so that one is settled too. */
  settleEarlier(e: StoredEvent): void {
    this.db.prepare("UPDATE event SET state='done', error='settled with a later mail: ' || COALESCE(error,'') WHERE session_id=? AND lane=(SELECT lane FROM event WHERE seq=?) AND seq<? AND state='dead' AND json_extract(body,'$.type')='mail_received'").run(e.session_id, e.seq, e.seq);
  }

  recover(): void {
    this.db.prepare("UPDATE event SET state='pending' WHERE state='processing'").run();
  }
}
