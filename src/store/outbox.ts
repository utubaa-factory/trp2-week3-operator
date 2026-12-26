import { sha256 } from '../hash.ts';
import { Action, contactHash, idemKeyOf, type ActionInput, type Gate, type Verdict } from '../policy/gate.ts';
import type { Explanation } from '../policy/explain.ts';
import type { Quote } from '../policy/prices.ts';
import type { Rule } from '../registry/schemas.ts';
import { tx, type Db } from './db.ts';
import { backoff, type Retry, type StoredEvent } from './events.ts';

export type OutboxState = 'ready' | 'sending' | 'done' | 'held' | 'declined' | 'blocked' | 'uncertain' | 'dead' | 'stale';
export type Approval = { id: string; idem_key: string; action: string; action_hash: string; policy_hash: string; state: 'open' | 'approved' | 'used' | 'withdrawn' | 'declined' | 'void'; decided_event: number | null; decided_ms: number | null };
export type OutboxRow = {
  seq: number; session_id: string; idem_key: string; kind: string; action: string; action_hash: string; state: OutboxState;
  tier: string; reasons: string; policy_hash: string; registry_version: string | null; approval_id: string | null;
  attempts: number; next_at: number; uncertain_at: number | null; source_event: number | null; result: string | null; error: string | null;
};
export type Claimed = { row: OutboxRow; action: Action; service: string };

/** Messages to the owner. They never wait for approval themselves, and a pending owner instruction does not hold them back. */
export const OWNER_KINDS = ['ask_owner', 'request_approval', 'notify_owner'];

/** Nothing that has arrived but is not handled yet speaks against sending `o` now. */
const FREE = `(o.kind IN (${OWNER_KINDS.map((k) => `'${k}'`).join(',')}) OR NOT EXISTS (
    SELECT 1 FROM event e WHERE e.session_id=o.session_id AND e.state<>'done' AND (e.hold='*' OR e.hold=o.contact_hash
      OR (e.hold IS NOT NULL AND e.lane=(SELECT p.email FROM prospect p WHERE p.session_id=o.session_id AND p.id=json_extract(o.action,'$.subject'))))))
  AND NOT EXISTS ( -- the owner's no is in, but not handled yet
    SELECT 1 FROM event e WHERE e.session_id=o.session_id AND e.state<>'done' AND json_extract(e.body,'$.ref')=o.approval_id
      AND json_extract(e.body,'$.type')='owner_decision' AND json_extract(e.body,'$.approve')=0)
  AND NOT (o.kind='send_mail' AND EXISTS ( -- it may say that a call is booked, so the call goes first
    SELECT 1 FROM outbox b WHERE b.session_id=o.session_id AND b.kind='book_call' AND b.source_event=o.source_event AND b.state IN ('ready','sending','uncertain')
      AND json_extract(b.action,'$.subject')=json_extract(o.action,'$.subject')))`;

/** Kept in `result` when the owner chose not to try a stuck send again. */
const LEFT = '"left by the owner"';

/** Is this the owner's own yes to this very request? Only a signed approval.decided call becomes an external owner_decision (frontdoor/events.ts); a mail never does. */
const gaveYes = (origin: string, body: Record<string, unknown>, approvalId: string): boolean =>
  origin === 'external' && body.type === 'owner_decision' && body.ref === approvalId && body.approve === true;

const stateFor = (v: Verdict): OutboxState => (v.tier === 'never' ? 'blocked' : v.tier === 'wait_for_owner' ? 'held' : 'ready');

/** Every side effect goes through here: decided once, re-checked at send time, sent under one fixed key. */
export class Outbox {
  constructor(
    private readonly db: Db,
    private readonly gate: Gate,
    private readonly retry: Retry,
    private readonly onDone: (row: OutboxRow, action: Action, virtualNow: number) => void = () => {},
    /** An unsent action was rejected because a price it uses changed. Runs inside the same transaction. */
    private readonly onStale: (row: OutboxRow, action: Action, old: Quote[], virtualNow: number) => void = () => {},
    /** What an approval request tells the owner besides the action and the rule. */
    private readonly explain: (row: OutboxRow, action: Action, virtualNow: number) => Partial<Explanation> = () => ({}),
  ) {}

  get(seq: number): OutboxRow | undefined {
    return this.db.prepare('SELECT * FROM outbox WHERE seq=?').get(seq) as OutboxRow | undefined;
  }

  private virtualNow(sessionId: string): number {
    return (this.db.prepare('SELECT virtual_ms FROM session WHERE id=?').get(sessionId) as { virtual_ms: number }).virtual_ms;
  }

  /** Call inside the transaction that marks the source event done. A blocked or outdated draft may be replaced, and a declined one by a different one; nothing else may. */
  enqueue(sessionId: string, input: ActionInput, sourceEvent: number | null): OutboxRow {
    const action = Action.parse(input);
    const key = idemKeyOf(sessionId, action);
    const v = this.gate.check(sessionId, action, this.virtualNow(sessionId));
    this.db
      .prepare(
        `INSERT INTO outbox (session_id, idem_key, kind, action, action_hash, state, tier, reasons, policy_hash, contact_hash, source_event, registry_version)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT (session_id, idem_key) DO UPDATE SET action=excluded.action, action_hash=excluded.action_hash, state=excluded.state,
           tier=excluded.tier, reasons=excluded.reasons, policy_hash=excluded.policy_hash, contact_hash=excluded.contact_hash, source_event=excluded.source_event,
           registry_version=excluded.registry_version, approval_id=NULL, attempts=0, next_at=0, error=NULL, result=NULL
         WHERE outbox.state IN ('blocked','stale') OR (outbox.state='declined' AND outbox.action_hash<>excluded.action_hash)`,
      )
      .run(sessionId, key, action.kind, JSON.stringify(action), sha256(action), stateFor(v), v.tier, JSON.stringify(v.reasons), v.policyHash, action.to ? contactHash(action.to) : null, sourceEvent, this.gate.prices.versions(sessionId, this.virtualNow(sessionId)));
    const row = this.byKey(sessionId, key)!;
    if (row.kind === 'send_mail') this.replaceOlderMails(row);
    if (row.state === 'held') this.askApproval(row);
    return row;
  }

  /** One unsent mail per person: the newest speaks for us, also over one that failed. A mail that waits for the owner does not push out one that may go. */
  private replaceOlderMails(row: OutboxRow): void {
    if (row.state !== 'ready' && row.state !== 'held') return;
    const subject = (JSON.parse(row.action) as Action).subject;
    const older = this.db
      .prepare("SELECT * FROM outbox WHERE session_id=? AND kind='send_mail' AND state IN ('ready','held','dead') AND seq<>? AND COALESCE(source_event,0)<? AND json_extract(action,'$.subject')=?")
      .all(row.session_id, row.seq, row.source_event ?? 0, subject) as OutboxRow[];
    for (const o of older) {
      if (row.state === 'held' && o.state === 'ready') continue;
      this.voidRequests(o);
      if (o.state === 'ready') this.refuse(o, 'a newer mail to the same person replaced it');
      this.db.prepare("UPDATE outbox SET state='stale', error='replaced by a newer mail' WHERE seq=?").run(o.seq);
    }
  }

  /** Calls booked or being booked with this person. */
  calls(sessionId: string, subject: string): { when: string; state: string; virtual_ms: number }[] {
    return this.db
      .prepare(`SELECT json_extract(o.action,'$.payload.when') "when", o.state, COALESCE(e.virtual_ms,0) virtual_ms FROM outbox o LEFT JOIN event e ON e.seq=o.source_event
                WHERE o.session_id=? AND o.kind='book_call' AND json_extract(o.action,'$.subject')=? AND o.state NOT IN ('blocked','declined','stale','dead') ORDER BY o.seq`)
      .all(sessionId, subject) as { when: string; state: string; virtual_ms: number }[];
  }

  /** The call did not come about: what we wrote together with it is not sent any more. True if there was such a mail. */
  dropMailsWith(call: OutboxRow): boolean {
    return this.db.prepare("UPDATE outbox SET state='stale', error='the call in it was not booked' WHERE session_id=? AND kind='send_mail' AND state IN ('ready','held') AND source_event=? AND json_extract(action,'$.subject')=json_extract(?,'$.subject')")
      .run(call.session_id, call.source_event, call.action).changes > 0;
  }

  /** An order that went out, or may have. */
  hasOrder(sessionId: string, subject: string): boolean {
    return this.db.prepare("SELECT 1 FROM outbox WHERE session_id=? AND kind='place_order' AND state IN ('done','sending','uncertain') AND json_extract(action,'$.subject')=?").get(sessionId, subject) !== undefined;
  }

  /** An order for them that is not placed yet: it waits for the owner's yes, or for its turn. */
  orderWaiting(sessionId: string, subject: string): boolean {
    return this.db.prepare("SELECT 1 FROM outbox WHERE session_id=? AND kind='place_order' AND state IN ('ready','held') AND json_extract(action,'$.subject')=?").get(sessionId, subject) !== undefined;
  }

  /** How often an agent asked the owner about this person. */
  questions(sessionId: string, subject: string): number {
    return (this.db.prepare("SELECT COUNT(*) n FROM outbox WHERE session_id=? AND kind='ask_owner' AND json_extract(action,'$.subject')=? AND json_extract(action,'$.payload.failed_send') IS NULL AND json_extract(action,'$.payload.failed_event') IS NULL").get(sessionId, subject) as { n: number }).n;
  }

  byKey(sessionId: string, idemKey: string): OutboxRow | undefined {
    return this.db.prepare('SELECT * FROM outbox WHERE session_id=? AND idem_key=?').get(sessionId, idemKey) as OutboxRow | undefined;
  }

  preview(sessionId: string, input: ActionInput, answering = false): Verdict {
    const action = Action.parse(input);
    if (this.gate.outdated(sessionId, action, this.virtualNow(sessionId))) return { tier: 'never', reasons: ['this states a price that is no longer in force'], policyHash: '', service: null };
    return this.gate.check(sessionId, Action.parse(input), this.virtualNow(sessionId), answering);
  }

  /** The rule in words that wants the owner's yes before this, whatever else stands in its way now. */
  asksFor(sessionId: string, a: Pick<Action, 'kind' | 'subject' | 'step'>): Rule | undefined {
    return this.gate.asksFor(sessionId, a, this.virtualNow(sessionId));
  }

  approval(sessionId: string, id: string): Approval | undefined {
    return this.db.prepare('SELECT * FROM approval WHERE session_id=? AND id=?').get(sessionId, id) as Approval | undefined;
  }

  /** One open request per held action: the same draft under the same rules is not asked twice, and a new draft voids the old request. */
  private askApproval(row: OutboxRow): void {
    if (OWNER_KINDS.includes(row.kind)) return;
    const a = JSON.parse(row.action) as Action;
    const now = this.virtualNow(row.session_id);
    // The owner is asked about the template, once, not about each mail that waits for it.
    if (a.template_id && this.gate.templates.list(row.session_id, now).some((t) => t.id === a.template_id && t.state === 'waiting')) return;
    const open = this.db.prepare("SELECT * FROM approval WHERE session_id=? AND idem_key=? AND state='open'").get(row.session_id, row.idem_key) as Approval | undefined;
    if (open && open.action_hash === row.action_hash && open.policy_hash === row.policy_hash) return;
    this.voidRequests(row);
    const { n } = this.db.prepare('SELECT COUNT(*) n FROM approval WHERE session_id=? AND idem_key=?').get(row.session_id, row.idem_key) as { n: number };
    const id = `approval-${sha256([row.idem_key, row.action_hash, row.policy_hash, n]).slice(0, 32)}`;
    this.db
      .prepare('INSERT INTO approval (id, session_id, idem_key, action, action_hash, policy_hash) VALUES (?,?,?,?,?,?)')
      .run(id, row.session_id, row.idem_key, row.action, row.action_hash, row.policy_hash);
    this.enqueue(
      row.session_id,
      { kind: 'request_approval', subject: a.subject, step: id, payload: { ref: id, action: a, action_key: row.idem_key, registry_version: row.registry_version, reasons: JSON.parse(row.reasons), ...this.explain(row, a, now) } },
      row.source_event,
    );
  }

  private voidRequests(row: OutboxRow): void {
    this.db.prepare("UPDATE approval SET state='void' WHERE session_id=? AND idem_key=? AND state='open'").run(row.session_id, row.idem_key);
  }

  /** Why the saved approval does not allow this action now, or null if it does. Only the record counts: neither the event that woke us nor anything on the action itself. */
  private approvalProblem(row: OutboxRow, action: Action, policyHash: string): string | null {
    const a = row.approval_id === null ? undefined : this.approval(row.session_id, row.approval_id);
    if (!a) return 'there is no approval on record for it';
    // 'used' is fine only for the action that used it: this is then a retry under the same key.
    if (a.state !== 'approved' && a.state !== 'used') return `the approval on record is ${a.state}`;
    if (a.idem_key !== row.idem_key) return 'the approval on record is for something else';
    const e = this.db.prepare('SELECT body, origin FROM event WHERE seq=? AND session_id=?').get(a.decided_event, row.session_id) as { body: string; origin: string } | undefined;
    if (!e || !gaveYes(e.origin, JSON.parse(e.body) as Record<string, unknown>, a.id)) return 'the record does not show that you gave it';
    if (a.action_hash !== sha256(action) || a.action_hash !== sha256(JSON.parse(a.action))) return 'it changed after your yes';
    if (a.policy_hash !== policyHash) return 'the rules, products or prices changed after your yes';
    const now = this.virtualNow(row.session_id);
    if (a.decided_ms === null || now - a.decided_ms >= this.gate.approvalMs(row.session_id, now)) return 'your yes has expired';
    return null;
  }

  /** An approved action that will not go out as approved: the approval ends here, and the owner hears why. Call inside a transaction. */
  private refuse(row: OutboxRow, why: string, next = ''): void {
    if (row.approval_id === null) return;
    const a = JSON.parse(row.action) as Action;
    this.db.prepare("UPDATE approval SET state='void', reason=? WHERE id=?").run(why, row.approval_id);
    this.db.prepare('UPDATE outbox SET approval_id=NULL, error=? WHERE seq=?').run(why, row.seq);
    this.enqueue(row.session_id, { kind: 'notify_owner', subject: a.subject, step: `not-done/${row.approval_id}`, payload: { note: `You said yes to this ${row.kind.replaceAll('_', ' ')} for ${a.subject}, but I did not do it: ${why}.${next}` } }, row.source_event);
  }

  /**
   * The owner's answer to one request. It counts once, and only for the exact draft and rules that request showed.
   * 'old' means it changed nothing; if the action still needs an answer, a new request has gone out.
   */
  decide(sessionId: string, approvalId: string, approve: boolean, by: Pick<StoredEvent, 'seq' | 'origin' | 'body'>): 'approved' | 'declined' | 'old' | 'late' | 'same' {
    // An answer counts only if the owner's own decision about this very request carried it.
    if (approve ? !gaveYes(by.origin, by.body, approvalId) : by.origin !== 'external' || by.body.type !== 'owner_decision') return 'old';
    const asked = this.approval(sessionId, approvalId);
    if (!asked) return 'old';
    const row = this.byKey(sessionId, asked.idem_key)!;
    const a = JSON.parse(row.action) as Action;
    if (!approve && row.approval_id === asked.id) {
      if (!this.canWithdraw(row, asked)) return 'late';
      this.db.prepare("UPDATE approval SET state='withdrawn', reason=? WHERE id=?").run(`taken back in event ${by.seq}`, asked.id);
      this.decline(row, a);
      return 'declined';
    }
    // The same answer twice is not a second answer.
    if (approve ? asked.state === 'approved' || asked.state === 'used' : asked.state === 'declined' || asked.state === 'withdrawn') return 'same';
    if (asked.state !== 'open') return 'old';
    const now = this.virtualNow(sessionId);
    if (row.state !== 'held' || row.action_hash !== asked.action_hash) {
      this.voidRequests(row);
      return 'old';
    }
    if (this.rejectIfOutdated(row, a, now)) return 'old';
    const v = this.gate.check(sessionId, a, now);
    if (approve && v.policyHash !== asked.policy_hash) {
      this.voidRequests(row);
      this.db.prepare('UPDATE outbox SET state=?, tier=?, reasons=?, policy_hash=? WHERE seq=?').run(stateFor(v), v.tier, JSON.stringify(v.reasons), v.policyHash, row.seq);
      if (stateFor(v) === 'held') this.askApproval(this.get(row.seq)!);
      return 'old';
    }
    const answer = approve ? 'approved' : 'declined';
    this.db.prepare('UPDATE approval SET state=?, decided_event=?, decided_ms=? WHERE id=?').run(answer, by.seq, now, asked.id);
    if (approve) this.db.prepare("UPDATE outbox SET state='ready', approval_id=? WHERE seq=?").run(asked.id, row.seq);
    else this.decline(row, a);
    return answer;
  }

  /** True while an approved action has not started, or certainly failed: then the owner can still take the yes back. */
  canWithdraw(row: OutboxRow, asked: Approval): boolean {
    return row.state === 'ready' && row.approval_id === asked.id;
  }

  private decline(row: OutboxRow, a: Action): void {
    this.db.prepare("UPDATE outbox SET state='declined', approval_id=NULL WHERE seq=?").run(row.seq);
    const { fallback, ...rest } = a;
    // Same key as the refused mail, so at most one of the two is ever sent.
    if (fallback) this.enqueue(row.session_id, { ...rest, payload: { ...a.payload, body: fallback.body }, draft: fallback.draft, quotes: fallback.quotes }, row.source_event);
  }

  /** Mails waiting for a template the owner has now decided about. After a yes they meet the gate again. Returns who they were for. Call inside a transaction. */
  templateDecided(sessionId: string, templateId: string, approved: boolean): string[] {
    const rows = this.db.prepare("SELECT * FROM outbox WHERE session_id=? AND state='held' AND json_extract(action,'$.template_id')=? ORDER BY seq").all(sessionId, templateId) as OutboxRow[];
    for (const r of rows) {
      const a = JSON.parse(r.action) as Action;
      if (!approved) this.db.prepare("UPDATE outbox SET state='declined' WHERE seq=?").run(r.seq);
      else if (!this.rejectIfOutdated(r, a, this.virtualNow(sessionId))) {
        const v = this.gate.check(sessionId, a, this.virtualNow(sessionId));
        this.db.prepare('UPDATE outbox SET state=?, tier=?, reasons=?, policy_hash=? WHERE seq=?').run(stateFor(v), v.tier, JSON.stringify(v.reasons), v.policyHash, r.seq);
        if (stateFor(v) === 'held') this.askApproval(this.get(r.seq)!);
      }
    }
    return rows.map((r) => (JSON.parse(r.action) as Action).subject);
  }

  /** A mail to this person that has not gone out yet. */
  mailWaiting(sessionId: string, subject: string): boolean {
    return this.db.prepare("SELECT 1 FROM outbox WHERE session_id=? AND kind='send_mail' AND state IN ('ready','held') AND json_extract(action,'$.subject')=?").get(sessionId, subject) !== undefined;
  }

  changesWaiting(sessionId: string): number {
    return (this.db.prepare("SELECT COUNT(*) n FROM outbox WHERE session_id=? AND kind='change_product' AND state='held'").get(sessionId) as { n: number }).n;
  }

  /** An action drafted at a price that has changed is never sent, whoever approved it. Call inside a transaction. */
  private rejectIfOutdated(row: OutboxRow, a: Action, now: number): boolean {
    const old = this.gate.outdated(row.session_id, a, now);
    if (!old) return false;
    this.voidRequests(row);
    this.refuse(row, 'a price it uses has changed');
    this.db.prepare("UPDATE outbox SET state='stale', error='a price it uses has changed' WHERE seq=?").run(row.seq);
    this.onStale(row, a, old, now);
    return true;
  }

  /** Right after a price change: rejects every unsent action that used the old price. Call inside a transaction. */
  rejectOutdated(sessionId: string): void {
    const rows = this.db.prepare("SELECT * FROM outbox WHERE session_id=? AND state IN ('ready','held')").all(sessionId) as OutboxRow[];
    for (const r of rows) this.rejectIfOutdated(r, JSON.parse(r.action) as Action, this.virtualNow(sessionId));
  }

  /** The last mail that really gave this person exactly this price. */
  deliveredQuote(sessionId: string, subject: string, q: Quote): OutboxRow | undefined {
    const rows = this.db.prepare("SELECT * FROM outbox WHERE session_id=? AND kind='send_mail' AND state='done' AND json_extract(action,'$.subject')=? ORDER BY seq DESC").all(sessionId, subject) as OutboxRow[];
    return rows.find((r) => (JSON.parse(r.action) as Action).quotes.some((x) => x.product_id === q.product_id && x.price_id === q.price_id && x.amount === q.amount && x.terms === q.terms));
  }

  hasOutdatedOrder(sessionId: string, subject: string): boolean {
    return this.db.prepare("SELECT 1 FROM outbox WHERE session_id=? AND kind='place_order' AND state='stale' AND json_extract(action,'$.subject')=?").get(sessionId, subject) !== undefined;
  }

  /**
   * Takes the next due send. In one transaction it checks the kill switch, re-runs the gate on the rules in
   * force now, reads the saved approval if one is needed, marks that as used and the row as sending. A price, rule, opt-out or stop that landed since drafting wins.
   */
  claim(now: number): Claimed | null {
    return tx(this.db, () => {
      for (;;) {
        const row = this.db
          .prepare(
            `SELECT o.* FROM outbox o JOIN session s ON s.id=o.session_id
             WHERE o.state='ready' AND o.next_at<=? AND s.state='running'
               AND ${FREE}
             ORDER BY o.seq LIMIT 1`,
          )
          .get(now) as OutboxRow | undefined;
        if (!row) return null;
        const action = JSON.parse(row.action) as Action;
        if (this.rejectIfOutdated(row, action, this.virtualNow(row.session_id))) continue;
        const v = this.gate.check(row.session_id, action, this.virtualNow(row.session_id));
        const problem = v.tier === 'wait_for_owner' ? this.approvalProblem(row, action, v.policyHash) : null;
        const state = v.tier === 'wait_for_owner' && !problem ? 'ready' : stateFor(v);
        this.db
          .prepare('UPDATE outbox SET state=?, action_hash=?, tier=?, reasons=?, policy_hash=?, attempts=attempts+? WHERE seq=?')
          .run(state === 'ready' ? 'sending' : state, sha256(action), v.tier, JSON.stringify(v.reasons), v.policyHash, state === 'ready' ? 1 : 0, row.seq);
        if (state === 'ready') this.db.prepare("UPDATE approval SET state='used', used_ms=? WHERE id=? AND state='approved'").run(this.virtualNow(row.session_id), row.approval_id);
        else this.refuse(row, problem ?? v.reasons.join('; '), state === 'held' ? ' I have asked you again.' : '');
        if (state === 'held') this.askApproval(this.get(row.seq)!);
        if (state === 'ready') return { row: this.get(row.seq)!, action, service: v.service! };
      }
    });
  }

  /** The last check again, for a send already taken: connecting takes time, and a stop, an opt-out or a no may have come meanwhile. */
  stillAllowed(seq: number): boolean {
    const row = this.db.prepare(`SELECT o.* FROM outbox o JOIN session s ON s.id=o.session_id WHERE o.seq=? AND o.state='sending' AND s.state='running' AND ${FREE}`).get(seq) as OutboxRow | undefined;
    if (!row) return false;
    const action = JSON.parse(row.action) as Action;
    const now = this.virtualNow(row.session_id);
    if (this.gate.outdated(row.session_id, action, now)) return false;
    const v = this.gate.check(row.session_id, action, now);
    return v.tier !== 'never' && (v.tier !== 'wait_for_owner' || this.approvalProblem(row, action, v.policyHash) === null);
  }

  done(seq: number, result: unknown): void {
    tx(this.db, () => {
      this.db.prepare("UPDATE outbox SET state='done', result=?, error=NULL WHERE seq=?").run(JSON.stringify(result ?? null), seq);
      const row = this.get(seq)!;
      const a = JSON.parse(row.action) as Action;
      this.onDone(row, a, this.virtualNow(row.session_id));
      if (row.tier !== 'act_and_tell') return;
      this.enqueue(row.session_id, { kind: 'notify_owner', subject: a.subject, step: row.idem_key, payload: { done: a } }, row.source_event);
    });
  }

  /** The service certainly did not act: safe to try again. Messages to the owner are never given up. True when this was the last try. */
  retryLater(row: OutboxRow, error: string, now: number): boolean {
    const dead = row.result === LEFT || (row.attempts >= this.retry.maxAttempts && !OWNER_KINDS.includes(row.kind));
    this.db
      .prepare('UPDATE outbox SET state=?, next_at=?, error=? WHERE seq=?')
      .run(dead ? 'dead' : 'ready', now + backoff(this.retry, Math.max(1, row.attempts)), error, row.seq);
    return dead && row.result !== LEFT;
  }

  /** The world moved on: what failed because something was closed may work now, so it starts counting again. */
  wake(sessionId: string): void {
    this.db.prepare("UPDATE outbox SET next_at=0, attempts=0 WHERE session_id=? AND state='ready'").run(sessionId);
  }

  dead(seq: number, error: string): void {
    this.db.prepare("UPDATE outbox SET state='dead', error=? WHERE seq=?").run(error, seq);
  }

  /** The service may or may not have acted: never resend until that is settled. */
  uncertain(row: OutboxRow, error: string, now: number): void {
    this.db
      .prepare("UPDATE outbox SET state='uncertain', uncertain_at=?, next_at=?, error=? WHERE seq=?")
      .run(now, now + backoff(this.retry, Math.max(1, row.attempts)), error, row.seq);
  }

  /** A lookup failed, or found nothing yet. True once, when that has happened as often as we would retry a send; looking up goes on after that. */
  lookupFailed(row: OutboxRow, error: string, now: number): boolean {
    this.db.prepare('UPDATE outbox SET attempts=attempts+1, next_at=?, error=? WHERE seq=?').run(now + backoff(this.retry, Math.max(1, row.attempts)), error, row.seq);
    return row.attempts + 1 === this.retry.maxAttempts && row.result === null;
  }

  /** How often the owner was asked about this send. */
  timesAsked(seq: number): number {
    return (this.db.prepare("SELECT COUNT(*) n FROM outbox WHERE kind='ask_owner' AND json_extract(action,'$.payload.failed_send')=?").get(seq) as { n: number }).n;
  }

  /** The owner's answer about a stuck send: try again, or leave it for good. False unless it answers the latest question. */
  resolveFailed(seq: number, round: number, retry: boolean): boolean {
    if (round !== this.timesAsked(seq)) return false;
    const sql = retry ? "UPDATE outbox SET state='ready', attempts=0, next_at=0" : `UPDATE outbox SET result='${LEFT}'`;
    return this.db.prepare(`${sql} WHERE seq=? AND state IN ('dead','uncertain') AND result IS NULL`).run(seq).changes === 1;
  }

  serviceOf(row: OutboxRow): string {
    return this.gate.check(row.session_id, JSON.parse(row.action) as Action, this.virtualNow(row.session_id)).service ?? '';
  }

  allUncertain(): OutboxRow[] {
    return this.db.prepare("SELECT * FROM outbox WHERE state='uncertain' ORDER BY seq").all() as OutboxRow[];
  }

  nextUncertain(now: number, services: string[], can: (row: OutboxRow) => boolean = () => true): OutboxRow | undefined {
    if (services.length === 0) return undefined;
    const rows = this.db
      .prepare("SELECT o.* FROM outbox o JOIN session s ON s.id=o.session_id WHERE o.state='uncertain' AND o.next_at<=? AND s.state='running' ORDER BY o.seq")
      .all(now) as OutboxRow[];
    return rows.find((r) => can(r) && services.includes(this.gate.check(r.session_id, JSON.parse(r.action) as Action, this.virtualNow(r.session_id)).service ?? ''));
  }

  recover(now: number): void {
    this.db.prepare("UPDATE outbox SET state='uncertain', uncertain_at=?, error='process stopped while sending' WHERE state='sending'").run(now);
  }
}
