import type { Db } from './store/db.ts';

type Row = Record<string, unknown>;
const DAY = 86_400_000;
const json = (v: unknown): unknown => (typeof v === 'string' ? (JSON.parse(v) as unknown) : null);
const day = (ms: unknown): number => Number((Number(ms) / DAY).toFixed(2));

/**
 * One line for each event a run handled: what arrived, which agent worked on it, what it was shown, which model answered and
 * at what cost, what it tried, and what the gate decided and why. All of it is read from the tables the engine works with.
 */
export function traceOf(db: Db, session: string): Row[] {
  const events = db.prepare('SELECT seq,event_key,body,virtual_ms,origin,state,attempts,copies,error FROM event WHERE session_id=? ORDER BY seq').all(session) as Row[];
  const steps = db.prepare('SELECT agent,turn,model,manifest,tool_results,input_tokens,output_tokens,list_usd FROM step WHERE event_seq=? ORDER BY seq');
  const actions = db.prepare('SELECT idem_key,kind,action,state,tier,reasons,attempts,error FROM outbox WHERE source_event=? ORDER BY seq');
  const stop = db.prepare('SELECT 1 FROM opt_out WHERE source_event=?');
  return events.map((e) => {
    const { type, ...trigger } = json(e.body) as Row;
    const turns = steps.all(e.seq as number) as Row[];
    return {
      step: e.seq, day: day(e.virtual_ms),
      trigger: { type, key: e.event_key, from: e.origin === 'external' ? 'outside' : 'our own code', ...(Number(e.copies) > 1 ? { copies: e.copies } : {}), ...trigger },
      agent: turns[0]?.agent ?? null,
      turns: turns.map((t) => ({
        model: t.model, tokens_in: t.input_tokens, tokens_out: t.output_tokens, list_price_usd: t.list_usd,
        context: json(t.manifest), tried: json(t.tool_results),
      })),
      actions: (actions.all(e.seq as number) as Row[]).map((a) => {
        const { to, subject, product_id, payload, claims } = json(a.action) as Row;
        return { key: String(a.idem_key).slice(0, 12), kind: a.kind, about: subject, ...(to ? { to } : {}), ...(product_id ? { product_id } : {}), ...((claims as unknown[] | undefined)?.length ? { claims } : {}), payload, gate: a.tier, reason: json(a.reasons), ended: a.state, ...(Number(a.attempts) > 1 ? { attempts: a.attempts } : {}), ...(a.error ? { error: a.error } : {}) };
      }),
      ...(stop.get(e.seq as number) ? { opted_out: true } : {}),
      ended: e.state, ...(Number(e.attempts) > 1 ? { attempts: e.attempts } : {}), ...(e.error ? { error: e.error } : {}),
    };
  });
}

/** What the agents remember at this moment: people, facts, promises, who opted out, and what the owner changed. */
export function memoryOf(db: Db, session: string, nowMs: number): Row {
  const all = (sql: string): Row[] => db.prepare(sql).all(session) as Row[];
  const memory = all('SELECT seq,subject,kind,body,due,source,at_ms,state,replaced_by FROM memory WHERE session_id=? ORDER BY seq');
  return {
    day: day(nowMs),
    people: all('SELECT id,name,company,stage,product_id FROM prospect WHERE session_id=? ORDER BY rowid').map((p) => ({
      ...p,
      remembers: memory.filter((m) => m.subject === p.id).map(({ seq, subject: _s, at_ms, due, replaced_by, ...m }) => ({ id: `m${String(seq)}`, ...m, learned_day: day(at_ms), ...(due ? { due } : {}), ...(replaced_by ? { replaced_by: `m${String(replaced_by)}` } : {}) })),
    })),
    opted_out: all("SELECT p.id FROM opt_out o JOIN event e ON e.seq=o.source_event JOIN prospect p ON p.session_id=o.session_id AND (p.email=lower(json_extract(e.body,'$.from')) OR p.id=json_extract(e.body,'$.prospect_id')) WHERE o.session_id=? ORDER BY o.source_event").map((x) => x.id),
    waiting_follow_ups: all("SELECT subject, due_ms FROM timer WHERE session_id=? AND state='waiting' ORDER BY due_ms").map((t) => ({ who: t.subject, due_day: day(t.due_ms) })),
    changed_by_owner: all("SELECT kind,id,body,effective_ms,source FROM registry_version WHERE session_id=? AND source<>'seed' ORDER BY seq").map((r) => ({ kind: r.kind, id: r.id, from_day: day(r.effective_ms), source: r.source, now: json(r.body) })),
    forecasts: all('SELECT stage, COUNT(*) made, COUNT(outcome) scored, COALESCE(SUM(outcome),0) came_true FROM forecast WHERE session_id=? GROUP BY stage'),
  };
}
