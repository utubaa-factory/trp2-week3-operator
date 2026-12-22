import { sha256 } from '../hash.ts';
import { Action, type ActionInput, type Gate, type Verdict } from '../policy/gate.ts';
import { tx, type Db } from './db.ts';
import { backoff, type Retry } from './events.ts';

export type OutboxState = 'ready' | 'sending' | 'done' | 'held' | 'declined' | 'blocked' | 'uncertain' | 'dead';
export type OutboxRow = {
  seq: number; session_id: string; idem_key: string; kind: string; action: string; action_hash: string; state: OutboxState;
  tier: string; reasons: string; policy_hash: string; approved_action_hash: string | null; approved_policy_hash: string | null;
  attempts: number; next_at: number; source_event: number | null; result: string | null; error: string | null;
};
export type Claimed = { row: OutboxRow; action: Action; service: string };

const stateFor = (v: Verdict): OutboxState => (v.tier === 'never' ? 'blocked' : v.tier === 'wait_for_owner' ? 'held' : 'ready');

/** Every side effect goes through here: decided once, re-checked at send time, sent under one fixed key. */
export class Outbox {
  constructor(private readonly db: Db, private readonly gate: Gate, private readonly retry: Retry) {}

  get(seq: number): OutboxRow | undefined {
    return this.db.prepare('SELECT * FROM outbox WHERE seq=?').get(seq) as OutboxRow | undefined;
  }

  private virtualNow(sessionId: string): number {
    return (this.db.prepare('SELECT virtual_ms FROM session WHERE id=?').get(sessionId) as { virtual_ms: number }).virtual_ms;
  }

  /** Call inside the transaction that marks the source event done. A blocked draft may be replaced; nothing else may. */
  enqueue(sessionId: string, input: ActionInput, sourceEvent: number | null): OutboxRow {
    const action = Action.parse(input);
    const key = sha256([sessionId, action.kind, action.subject, action.step]);
    const v = this.gate.check(sessionId, action, this.virtualNow(sessionId));
    this.db
      .prepare(
        `INSERT INTO outbox (session_id, idem_key, kind, action, action_hash, state, tier, reasons, policy_hash, source_event)
         VALUES (?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (session_id, idem_key) DO UPDATE SET action=excluded.action, action_hash=excluded.action_hash, state=excluded.state,
           tier=excluded.tier, reasons=excluded.reasons, policy_hash=excluded.policy_hash, source_event=excluded.source_event
         WHERE outbox.state='blocked'`,
      )
      .run(sessionId, key, action.kind, JSON.stringify(action), sha256(action), stateFor(v), v.tier, JSON.stringify(v.reasons), v.policyHash, sourceEvent);
    return this.db.prepare('SELECT * FROM outbox WHERE session_id=? AND idem_key=?').get(sessionId, key) as OutboxRow;
  }

  /** An approval covers this exact action under the policy the owner saw. If either changes, it is asked again. */
  decide(sessionId: string, idemKey: string, approve: boolean): boolean {
    const sql = approve
      ? "UPDATE outbox SET state='ready', approved_action_hash=action_hash, approved_policy_hash=policy_hash WHERE session_id=? AND idem_key=? AND state='held'"
      : "UPDATE outbox SET state='declined' WHERE session_id=? AND idem_key=? AND state='held'";
    return this.db.prepare(sql).run(sessionId, idemKey).changes === 1;
  }

  /**
   * Takes the next due send. In one transaction it checks the kill switch, re-runs the gate on the rules in
   * force now, and marks the row as sending. A price, rule, opt-out or stop that landed since drafting wins.
   */
  claim(now: number): Claimed | null {
    return tx(this.db, () => {
      for (;;) {
        const row = this.db
          .prepare(
            `SELECT o.* FROM outbox o JOIN session s ON s.id=o.session_id
             WHERE o.state='ready' AND o.next_at<=? AND s.state='running' ORDER BY o.seq LIMIT 1`,
          )
          .get(now) as OutboxRow | undefined;
        if (!row) return null;
        const action = JSON.parse(row.action) as Action;
        const v = this.gate.check(row.session_id, action, this.virtualNow(row.session_id));
        const approved = v.tier === 'wait_for_owner' && row.approved_action_hash === row.action_hash && row.approved_policy_hash === v.policyHash;
        const state = approved ? 'ready' : stateFor(v);
        this.db
          .prepare('UPDATE outbox SET state=?, tier=?, reasons=?, policy_hash=?, attempts=attempts+? WHERE seq=?')
          .run(state === 'ready' ? 'sending' : state, v.tier, JSON.stringify(v.reasons), v.policyHash, state === 'ready' ? 1 : 0, row.seq);
        if (state === 'ready') return { row: this.get(row.seq)!, action, service: v.service! };
      }
    });
  }

  done(seq: number, result: unknown): void {
    this.db.prepare("UPDATE outbox SET state='done', result=?, error=NULL WHERE seq=?").run(JSON.stringify(result ?? null), seq);
  }

  /** The service certainly did not act: safe to try again. */
  retryLater(row: OutboxRow, error: string, now: number): void {
    const dead = row.attempts >= this.retry.maxAttempts;
    this.db
      .prepare('UPDATE outbox SET state=?, next_at=?, error=? WHERE seq=?')
      .run(dead ? 'dead' : 'ready', now + backoff(this.retry, row.attempts), error, row.seq);
  }

  dead(seq: number, error: string): void {
    this.db.prepare("UPDATE outbox SET state='dead', error=? WHERE seq=?").run(error, seq);
  }

  /** The service may or may not have acted: never resend until that is settled. */
  uncertain(row: OutboxRow, error: string, now: number): void {
    this.db
      .prepare("UPDATE outbox SET state='uncertain', next_at=?, error=? WHERE seq=?")
      .run(now + backoff(this.retry, Math.max(1, row.attempts)), error, row.seq);
  }

  nextUncertain(now: number, services: string[]): OutboxRow | undefined {
    if (services.length === 0) return undefined;
    const rows = this.db
      .prepare("SELECT o.* FROM outbox o JOIN session s ON s.id=o.session_id WHERE o.state='uncertain' AND o.next_at<=? AND s.state='running' ORDER BY o.seq")
      .all(now) as OutboxRow[];
    return rows.find((r) => services.includes(this.gate.check(r.session_id, JSON.parse(r.action) as Action, this.virtualNow(r.session_id)).service ?? ''));
  }

  recover(): void {
    this.db.prepare("UPDATE outbox SET state='uncertain', error='process stopped while sending' WHERE state='sending'").run();
  }
}
