import { sha256 } from '../hash.ts';
import { tx, type Db } from './db.ts';

export type StoredEvent = { seq: number; session_id: string; event_key: string; body: Record<string, unknown>; virtual_ms: number; attempts: number; origin: 'external' | 'internal' };
export type Retry = { maxAttempts: number; baseMs: number; capMs: number };
export const backoff = (r: Retry, attempt: number): number => Math.min(r.capMs, r.baseMs * 2 ** (attempt - 1));

export class Events {
  constructor(private readonly db: Db, private readonly retry: Retry) {}

  /** Durable once this returns. A repeated key keeps the first copy, even if the repeat's content differs. */
  ingest(sessionId: string, key: string, body: unknown, virtualMs: number | null, o: { hold?: string | null; origin?: 'external' | 'internal' } = {}): void {
    tx(this.db, () => this.put(sessionId, key, body, virtualMs, o));
  }

  /** Same as ingest, for use inside a transaction. The two origins have separate keys, so neither can block the other. */
  put(sessionId: string, eventKey: string, body: unknown, virtualMs: number | null, o: { hold?: string | null; origin?: 'external' | 'internal' } = {}): void {
    const hash = sha256(body);
    const origin = o.origin ?? 'external';
    const key = origin === 'internal' ? `internal/${eventKey}` : eventKey.replace(/^internal\//, 'external/internal/');
      if (virtualMs !== null) this.db.prepare('UPDATE session SET virtual_ms=MAX(virtual_ms,?) WHERE id=?').run(virtualMs, sessionId);
      this.db
        .prepare(
          `INSERT INTO event (session_id, event_key, body, body_hash, origin, hold, virtual_ms)
           VALUES (?,?,?,?,?,?,COALESCE(?, (SELECT virtual_ms FROM session WHERE id=?)))
           ON CONFLICT (session_id, event_key) DO UPDATE SET
             copies=copies+1, conflicting_copies=conflicting_copies+(body_hash<>excluded.body_hash)`,
        )
        .run(sessionId, key, JSON.stringify(body), hash, origin, o.hold ?? null, virtualMs, sessionId);
  }

  claim(now: number): StoredEvent | null {
    const row = this.db
      .prepare(
        `UPDATE event SET state='processing', attempts=attempts+1 WHERE seq=(
           SELECT e.seq FROM event e JOIN session s ON s.id=e.session_id
           WHERE e.state='pending' AND e.next_at<=? AND s.state='running' ORDER BY e.seq LIMIT 1)
         RETURNING seq, session_id, event_key, body, virtual_ms, attempts, origin`,
      )
      .get(now) as (Omit<StoredEvent, 'body'> & { body: string }) | undefined;
    return row ? { ...row, body: JSON.parse(row.body) as Record<string, unknown> } : null;
  }

  /** Call inside the transaction that stores the event's decisions. */
  done(seq: number): void {
    this.db.prepare("UPDATE event SET state='done', error=NULL WHERE seq=?").run(seq);
  }

  fail(e: StoredEvent, error: string, now: number): void {
    const dead = e.attempts >= this.retry.maxAttempts;
    this.db
      .prepare('UPDATE event SET state=?, next_at=?, error=? WHERE seq=?')
      .run(dead ? 'dead' : 'pending', now + backoff(this.retry, e.attempts), error, e.seq);
  }

  /** No capacity right now (for example every free model is at its limit): wait without using up an attempt. */
  defer(e: StoredEvent, untilMs: number, reason: string): void {
    this.db.prepare("UPDATE event SET state='pending', attempts=attempts-1, next_at=?, error=? WHERE seq=?").run(untilMs, reason, e.seq);
  }

  recover(): void {
    this.db.prepare("UPDATE event SET state='pending' WHERE state='processing'").run();
  }
}
