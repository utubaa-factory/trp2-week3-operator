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
