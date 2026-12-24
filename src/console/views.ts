import { DatabaseSync } from 'node:sqlite';
import type { Action } from '../policy/gate.ts';

/** What each screen shows, read from a run's own records. Read only: the console cannot change a run. */

type Row = Record<string, string | number | null>;
type ToolResult = { tool: string; input: Record<string, unknown>; ok: boolean; message: string };
const parse = <T>(v: unknown): T => JSON.parse(String(v)) as T;

export function read<T>(file: string, view: (db: DatabaseSync) => T): T {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout=3000');
    return view(db);
  } finally {
    db.close();
  }
}

const all = (db: DatabaseSync, sql: string, ...args: (string | number)[]): Row[] => db.prepare(sql).all(...args) as Row[];
const num = (db: DatabaseSync, sql: string): number => Number(all(db, sql)[0]!.n);

/** The agent works for one session per run. */
const session = (db: DatabaseSync): string => String(all(db, 'SELECT id FROM session ORDER BY rowid LIMIT 1')[0]?.id ?? '');

const triggerOf = (body: unknown): string => {
  const b = parse<Record<string, unknown>>(body ?? '{}');
  switch (b.type) {
    case 'mail_received': return `They wrote: "${String(b.body ?? '')}"`;
    case 'owner_message': return `You wrote: "${String(b.text ?? '')}"`;
    case 'owner_decision': return b.approve ? 'The owner said yes.' : 'The owner said no.';
    case 'prospect_added': return 'This person was added to the list.';
    case 'order_status': return `Delivery reported: ${String(b.status)}.`;
    case 'stage_changed': return `They moved to "${String(b.stage).replaceAll('_', ' ')}".`;
    case 'follow_up': return 'A follow-up it had planned came due.';
    default: return String(b.type ?? 'Unknown').replaceAll('_', ' ');
  }
};

/** Mails sent and replies received on each day, with no day left out. */
function perDay(db: DatabaseSync): { day: number; mails: number; replies: number }[] {
  const DAY = 86_400_000;
  const by = (sql: string): Map<number, number> => new Map(all(db, sql).map((r) => [Number(r.day), Number(r.n)]));
  const mails = by(`SELECT e.virtual_ms/${DAY} day, COUNT(*) n FROM outbox o JOIN event e ON e.seq=o.source_event WHERE o.kind='send_mail' AND o.state='done' GROUP BY 1`);
  const replies = by(`SELECT e.virtual_ms/${DAY} day, COUNT(*) n FROM inbound i JOIN event e ON e.seq=i.event_seq GROUP BY 1`);
  const length = Math.max(Math.ceil(num(db, 'SELECT COALESCE(MAX(virtual_ms),0) n FROM session') / DAY), ...[...mails.keys(), ...replies.keys()].map((d) => d + 1), 0);
  return Array.from({ length }, (_, d) => ({ day: d + 1, mails: mails.get(d) ?? 0, replies: replies.get(d) ?? 0 }));
}

export function today(db: DatabaseSync) {
  const s = session(db);
  const models = all(db, 'SELECT model, COUNT(*) n FROM step GROUP BY model ORDER BY n DESC');
  const sent = (kind: string): number => Number(all(db, "SELECT COUNT(*) n FROM outbox WHERE state='done' AND kind=?", kind)[0]!.n);
  return {
    now: num(db, 'SELECT COALESCE(MAX(virtual_ms),0) n FROM session'),
    scripted: models.every((m) => m.model === 'scripted'),
    models,
    counts: { mails: sent('send_mail'), calls: sent('book_call'), orders: sent('place_order'), waiting: num(db, "SELECT COUNT(*) n FROM approval WHERE state='open'"), replies: num(db, 'SELECT COUNT(*) n FROM inbound') },
    days: perDay(db),
    people: all(db, 'SELECT id, name, company, stage FROM prospect WHERE session_id=? ORDER BY rowid', s),
    agents: all(db, 'SELECT agent, COUNT(*) calls, SUM(input_tokens) input_tokens, SUM(output_tokens) output_tokens, SUM(list_usd) list_usd FROM step GROUP BY agent ORDER BY input_tokens DESC'),
    recent: all(
      db,
      `SELECT o.kind, o.subject id, p.name, e.virtual_ms at FROM (SELECT *, json_extract(action,'$.subject') subject FROM outbox) o
       JOIN event e ON e.seq=o.source_event JOIN prospect p ON p.id=o.subject AND p.session_id=o.session_id
       WHERE o.state='done' AND o.kind IN ('send_mail','book_call','place_order') ORDER BY e.virtual_ms DESC, o.seq DESC LIMIT 7`,
    ),
  };
}

export function people(db: DatabaseSync) {
  return {
    people: all(
      db,
      `SELECT p.id, p.name, p.company, p.role, p.stage,
        (SELECT COUNT(*) FROM inbound i WHERE i.session_id=p.session_id AND i.subject=p.id) replies,
        (SELECT COUNT(*) FROM outbox o WHERE o.session_id=p.session_id AND o.kind='send_mail' AND o.state='done' AND json_extract(o.action,'$.subject')=p.id) mails
       FROM prospect p WHERE p.session_id=? ORDER BY replies DESC, mails DESC, p.name`,
      session(db),
    ),
  };
}

function evidenceIn(db: DatabaseSync): Map<string, string> {
  const products = all(db, "SELECT body FROM registry_version WHERE kind='products' ORDER BY seq").map((r) => parse<{ evidence?: { id: string; claim: string }[] }>(r.body));
  return new Map(products.flatMap((p) => p.evidence ?? []).map((e) => [e.id, e.claim]));
}

export function person(db: DatabaseSync, id: string) {
  const s = session(db);
  const who = all(db, 'SELECT id, name, email, company, role, notes, stage FROM prospect WHERE session_id=? AND id=?', s, id)[0];
  if (!who) return null;
  const claims = evidenceIn(db);
  const theirs = all(db, 'SELECT i.title, i.body, e.virtual_ms at, e.seq FROM inbound i JOIN event e ON e.seq=i.event_seq WHERE i.session_id=? AND i.subject=?', s, id).map((r) => ({
    from: 'them' as const, kind: 'mail_received', at: Number(r.at), order: Number(r.seq) * 2, subject: r.title, body: r.body,
  }));
  const ours = all(
    db,
    `SELECT o.kind, o.action, o.state, o.tier, o.reasons, e.virtual_ms at, e.seq, e.body cause FROM outbox o JOIN event e ON e.seq=o.source_event
     WHERE o.session_id=? AND o.kind IN ('send_mail','book_call','place_order') AND json_extract(o.action,'$.subject')=?`,
    s, id,
  ).map((r) => {
    const a = parse<Action>(r.action);
    return {
      from: 'agent' as const, kind: String(r.kind), state: r.state, at: Number(r.at), order: Number(r.seq) * 2 + 1,
      subject: a.payload.subject ?? null,
      body: a.payload.body ?? a.payload.about ?? a.payload.request ?? '', when: a.payload.when ?? null,
      why: {
        trigger: triggerOf(r.cause),
        rules: parse<string[]>(r.reasons).filter((x) => !x.startsWith('default for')),
        waited: r.tier === 'wait_for_owner',
        template: a.template_id !== undefined,
        evidence: (a.claims ?? []).map((c) => ({ id: c, claim: claims.get(c) ?? 'No evidence entry' })),
        prices: (a.quotes ?? []).map((q) => ({ amount: q.amount, terms: q.terms })),
      },
    };
  });
  const refused = results(db, id).filter((r) => !r.ok);
  return {
    person: who,
    items: [...theirs, ...ours].sort((a, b) => a.at - b.at || a.order - b.order),
    memory: all(db, "SELECT kind, body, due, at_ms at FROM memory WHERE session_id=? AND subject=? AND state='current' ORDER BY seq", s, id),
    refused: refused.length,
  };
}

export function approvals(db: DatabaseSync) {
  const said = new Map(
    all(db, "SELECT body, virtual_ms FROM event WHERE json_extract(body,'$.type')='owner_decision'").map((e) => {
      const b = parse<{ ref: string; comment?: string }>(e.body);
      return [b.ref, { at: Number(e.virtual_ms), comment: b.comment ?? null }];
    }),
  );
  const names = new Map(all(db, 'SELECT id, name FROM prospect').map((p) => [String(p.id), String(p.name)]));
  return {
    approvals: all(
      db,
      `SELECT a.id, a.action, a.state, o.reasons, e.virtual_ms at FROM approval a
       LEFT JOIN outbox o ON o.session_id=a.session_id AND o.idem_key=a.idem_key LEFT JOIN event e ON e.seq=o.source_event
       ORDER BY a.state<>'open', a.rowid`,
    ).map((r) => {
      const a = parse<Action>(r.action);
      return {
        id: r.id, kind: a.kind, state: ({ used: 'approved', withdrawn: 'declined' } as Record<string, string>)[String(r.state)] ?? r.state, // what the owner said at: r.at, person: names.get(a.subject) ?? null,
        subject: a.payload.subject ?? null, body: String(a.payload.body ?? a.payload.request ?? ''),
        their_words: a.payload.their_words ?? null,
        prices: (a.quotes ?? []).map((q) => ({ amount: q.amount, terms: q.terms })),
        reasons: parse<string[]>(r.reasons ?? '[]').filter((x) => !x.startsWith('default for')),
        decided: said.get(String(r.id)) ?? null,
      };
    }),
  };
}

function results(db: DatabaseSync, lane?: string): (ToolResult & { lane: string | null; at: number })[] {
  const rows = all(db, `SELECT s.tool_results, e.lane, e.virtual_ms at FROM step s JOIN event e ON e.seq=s.event_seq WHERE s.tool_results IS NOT NULL ${lane === undefined ? '' : 'AND e.lane=?'} ORDER BY s.seq`, ...(lane === undefined ? [] : [lane]));
  return rows.flatMap((r) => parse<ToolResult[]>(r.tool_results).map((t) => ({ ...t, lane: r.lane as string | null, at: Number(r.at) })));
}

/** The refusals are written for the model. These say the same to a person; one without an entry is shown as it is. */
const PLAIN: [RegExp, string][] = [
  [/is not one of your tools$/, 'It used a tool that was never given to that agent.'],
  [/^a prospect at .* cannot move to|^you may set only these stages/, 'It tried to move a customer to a stage they had not reached.'],
  [/^they have not written to us/, 'It tried to send unapproved wording to someone who has not written to us.'],
  [/^use_template .* already covers this mail/, 'It proposed new wording where approved wording already exists.'],
  [/^no template /, 'It asked for approved wording that does not exist.'],
  [/^write the placeholder instead/, 'It typed a price by hand instead of taking it from the price list.'],
  [/^the owner did not write|must be copied from the owner's message/, 'It claimed the owner had said something they had not.'],
  [/^RULE-\d+ is locked/, 'It tried to change a rule that is locked.'],
  [/^the owner declined exactly this/, 'It tried again with wording the owner had already declined.'],
];

const reasonOf = (message: string): string => {
  const m = message.replace(/^refused: /, '');
  return PLAIN.find(([re]) => re.test(m))?.[1] ?? m.split('; ')[0]!;
};

/** Everything the model tried, and what the code did with it. */
export function proof(db: DatabaseSync) {
  const tried = results(db);
  const refused = tried.filter((t) => !t.ok);
  const waits = (t: ToolResult): boolean => t.ok && t.message.startsWith('waiting for the owner');
  const held = tried.filter(waits);
  const reasons = new Map<string, number>();
  for (const t of refused) reasons.set(reasonOf(t.message), (reasons.get(reasonOf(t.message)) ?? 0) + 1);
  // Real drafts, one for each wording. Of its copies, the one with the fewest other faults shows best why it was stopped.
  const claimed = (t: ToolResult): number => (Array.isArray(t.input.claims) ? t.input.claims.length : 0) + Number(typeof t.input.to === 'string');
  const seen = new Set<string>();
  const examples = [...refused, ...held]
    .filter((t) => typeof t.input.body === 'string' && t.message.includes('RULE-') && !/RULE-0(09|13)/.test(t.message))
    .sort((a, b) => claimed(a) - claimed(b))
    .filter((t) => !seen.has(String(t.input.body)) && seen.add(String(t.input.body)))
    .map((t) => ({ draft: String(t.input.body), held: t.ok, cited: Array.isArray(t.input.claims) ? t.input.claims.map(String) : [], why: t.message.replace(/^(refused|waiting for the owner): /, '').split('; ').filter((x) => x.startsWith('RULE-')) }))
    .sort((a, b) => Number(a.held) - Number(b.held))
    .slice(0, 8);
  return {
    attempts: tried.length, refused: refused.length, held: held.length, allowed: tried.length - refused.length - held.length,
    outcomes: tried.map((t) => (!t.ok ? 'r' : waits(t) ? 'h' : 'a')).join(''),
    mails: num(db, "SELECT COUNT(*) n FROM outbox WHERE state='done' AND kind='send_mail'"),
    reasons: [...reasons].map(([why, n]) => ({ why, n })).sort((a, b) => b.n - a.n),
    examples,
  };
}
