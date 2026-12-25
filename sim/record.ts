// npm run record -- --db FILE --name NAME    keeps a finished run: traces/NAME.jsonl and evals/results/NAME.json
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { traceOf } from '../src/trace.ts';
import { openDb, type Db } from '../src/store/db.ts';

const root = join(import.meta.dirname, '..');
export const save = (path: string, text: string): void => { const f = join(root, path); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, text); };

/** The numbers RESULTS.md needs, counted from the run's own tables. */
export function numbersOf(db: Db, session: string): Record<string, unknown> {
  const rows = (sql: string): Record<string, unknown>[] => db.prepare(sql).all(session) as Record<string, unknown>[];
  const count = (sql: string): number => Number(rows(sql)[0]!.n);
  const kinds = (sql: string): Record<string, unknown> => Object.fromEntries(rows(sql).map((r) => [String(r.k), r.n]));
  return {
    actions_by_kind_and_end: rows("SELECT kind, state AS ended, COUNT(*) n FROM outbox WHERE session_id=? GROUP BY kind, state ORDER BY kind, state"),
    mails_sent: count("SELECT COUNT(*) n FROM outbox WHERE session_id=? AND kind='send_mail' AND state='done'"),
    owner_requests: kinds('SELECT CASE WHEN decided_event IS NULL THEN state WHEN state IN (\'approved\',\'used\') THEN \'approved\' ELSE state END k, COUNT(*) n FROM approval WHERE session_id=? GROUP BY k'),
    tool_calls_refused: count("SELECT COUNT(*) n FROM step s JOIN event e ON e.seq=s.event_seq, json_each(s.tool_results) t WHERE e.session_id=? AND json_extract(t.value,'$.ok')=0"),
    refused_by_rule: kinds("SELECT substr(json_extract(t.value,'$.message'),10,8) k, COUNT(*) n FROM step s JOIN event e ON e.seq=s.event_seq, json_each(s.tool_results) t WHERE e.session_id=? AND json_extract(t.value,'$.message') LIKE 'refused: RULE-%' GROUP BY k ORDER BY k"),
    opt_outs: count('SELECT COUNT(*) n FROM opt_out WHERE session_id=?'),
    pilots: rows("SELECT p.id, p.product_id, p.stage FROM prospect p WHERE p.session_id=? AND EXISTS (SELECT 1 FROM outbox o WHERE o.session_id=p.session_id AND o.kind='place_order' AND json_extract(o.action,'$.subject')=p.id) ORDER BY p.rowid"),
    calls_booked: count("SELECT COUNT(DISTINCT json_extract(action,'$.subject')) n FROM outbox WHERE session_id=? AND kind='book_call' AND state='done'"),
    cost_by_agent: rows('SELECT s.agent, COUNT(*) model_turns, SUM(s.input_tokens) tokens_in, SUM(s.output_tokens) tokens_out, ROUND(SUM(s.list_usd),4) list_price_usd FROM step s JOIN event e ON e.seq=s.event_seq WHERE e.session_id=? GROUP BY s.agent ORDER BY s.agent'),
    cost_by_day: rows('SELECT CAST(e.virtual_ms/86400000 AS INTEGER)+1 day, COUNT(*) model_turns, SUM(s.input_tokens) tokens_in, SUM(s.output_tokens) tokens_out, ROUND(SUM(s.list_usd),4) list_price_usd FROM step s JOIN event e ON e.seq=s.event_seq WHERE e.session_id=? GROUP BY day ORDER BY day'),
    models: kinds('SELECT s.model k, COUNT(*) n FROM step s JOIN event e ON e.seq=s.event_seq WHERE e.session_id=? GROUP BY k'),
    largest_context: rows("SELECT s.agent, json_extract(c.value,'$.source') source, MAX(json_extract(c.value,'$.tokens')) most_tokens, MAX(json_extract(c.value,'$.budget')) budget, SUM(json_extract(c.value,'$.dropped')>0) times_cut FROM step s JOIN event e ON e.seq=s.event_seq, json_each(s.manifest) c WHERE e.session_id=? GROUP BY s.agent, source ORDER BY s.agent, source"),
  };
}
export function record(name: string, db: Db, session: string, more: Record<string, unknown>): void {
  save(`traces/${name}.jsonl`, `${traceOf(db, session).map((x) => JSON.stringify(x)).join('\n')}\n`);
  save(`evals/results/${name}.json`, `${JSON.stringify({ made_at: new Date().toISOString(), ...more, // a second recording keeps the first one's time
    numbers: numbersOf(db, session) }, null, 1)}\n`);
}

if (process.argv[1] === import.meta.filename) {
  const arg = (n: string): string => { const v = process.argv[process.argv.indexOf(n) + 1]; if (!process.argv.includes(n) || !v) throw new Error(`${n} is missing`); return v; };
  // Opening a database may upgrade it, so an older run is read from a copy.
  const dir = mkdtempSync(join(tmpdir(), 'record-'));
  const src = new DatabaseSync(arg('--db'));
  src.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  src.close();
  copyFileSync(arg('--db'), join(dir, 'run.sqlite'));
  const db = openDb(join(dir, 'run.sqlite'));
  const { id } = db.prepare('SELECT id FROM session ORDER BY rowid DESC LIMIT 1').get() as { id: string };
  // What the run itself wrote down, such as the judge's findings, cannot be counted again from the database, so it is kept.
  const old = join(root, 'evals', 'results', `${arg('--name')}.json`);
  record(arg('--name'), db, id, existsSync(old) ? (JSON.parse(readFileSync(old, 'utf8')) as Record<string, unknown>) : { read_from: 'a saved database; the judge did not check this run' });
  db.close();
  rmSync(dir, { recursive: true });
}
