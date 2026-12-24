import type { Registry, Seed } from '../registry/registry.ts';
import { tx, type Db } from './db.ts';

export type Session = { id: string; state: 'running' | 'stopped'; virtual_ms: number; started_at: string; stopped_at: string | null; stop_reason: string | null };
const COLS = 'id, state, virtual_ms, started_at, stopped_at, stop_reason';

export class Sessions {
  constructor(private readonly db: Db, private readonly registry: Registry, private readonly seed: Seed) {}

  get(id: string): Session | undefined {
    return this.db.prepare(`SELECT ${COLS} FROM session WHERE id=?`).get(id) as Session | undefined;
  }

  list(): Session[] {
    return this.db.prepare(`SELECT ${COLS} FROM session ORDER BY started_at, id`).all() as Session[];
  }

  /** The run that was opened last. Only one may be open at a time. */
  newest(): Session | undefined {
    return this.db.prepare(`SELECT ${COLS} FROM session ORDER BY rowid DESC LIMIT 1`).get() as Session | undefined;
  }

  /** Virtual time only moves forward. */
  advance(id: string, virtualMs: number | null): void {
    if (virtualMs !== null) this.db.prepare('UPDATE session SET virtual_ms=MAX(virtual_ms,?) WHERE id=?').run(virtualMs, id);
  }

  /** The run's key to the world, so that it can be kept out of what we save. */
  worldToken(id: string): string | undefined {
    const row = this.db.prepare("SELECT json_extract(envelope,'$.world.operator_token') t FROM session WHERE id=?").get(id) as { t: unknown } | undefined;
    return typeof row?.t === 'string' ? row.t : undefined;
  }

  /** What we answered to this call before, if we did. */
  answer(id: string, tool: string, key: string): Record<string, unknown> | undefined {
    const row = this.db.prepare('SELECT output FROM answer WHERE session_id=? AND tool=? AND key=?').get(id, tool, key) as { output: string } | undefined;
    return row && (JSON.parse(row.output) as Record<string, unknown>);
  }

  /** Keeps the first answer to a call and returns it, also when two copies of the call were waiting at once. */
  remember(id: string, tool: string, key: string, output: Record<string, unknown>): Record<string, unknown> {
    this.db.prepare('INSERT OR IGNORE INTO answer (session_id, tool, key, output) VALUES (?,?,?,?)').run(id, tool, key, JSON.stringify(output));
    return this.answer(id, tool, key)!;
  }

  /** Starting the same session again keeps its history and never lifts a stop. */
  start(id: string, envelope: unknown, virtualMs: number): Session {
    return tx(this.db, () => {
      if (this.get(id)) {
        this.db.prepare('UPDATE session SET envelope=? WHERE id=?').run(JSON.stringify(envelope), id);
      } else {
        this.db
          .prepare("INSERT INTO session (id, state, envelope, virtual_ms, started_at) VALUES (?,'running',?,?,?)")
          .run(id, JSON.stringify(envelope), virtualMs, new Date().toISOString());
        this.registry.seed(id, this.seed);
      }
      return this.get(id)!;
    });
  }

  /** Kill switch. Committed before we answer; the dispatcher reads it in the same transaction that claims a send. */
  stop(id: string, reason: string): Session | undefined {
    this.db
      .prepare("UPDATE session SET state='stopped', stopped_at=?, stop_reason=? WHERE id=? AND state='running'")
      .run(new Date().toISOString(), reason, id);
    return this.get(id);
  }
}
