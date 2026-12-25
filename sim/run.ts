// npm run market -- [good|hostile|live] [--days N] [--teams N] [--people N] [--db FILE] [--out FILE] [--record NAME]
// --record NAME keeps the run in the repository: traces/NAME.jsonl, memory/NAME/week-N.json and evals/results/NAME.json.
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { callLive } from '../src/model/live.ts';
import { FreeTierRouter, type Model } from '../src/model/model.ts';
import { readSeed } from '../src/registry/registry.ts';
import { openDb } from '../src/store/db.ts';
import { memoryOf } from '../src/trace.ts';
import { record, save } from './record.ts';
import { runMarket, SESSION } from './market.ts';
import { goodModel, hostileModel } from './models.ts';
import { inventedTeams, worldPeople } from './personas.ts';

const root = join(import.meta.dirname, '..');
const arg = (name: string, d: number): number => { const i = process.argv.indexOf(name); return i < 0 ? d : Number(process.argv[i + 1]); };
const file = (name: string): string | undefined => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
const which = process.argv[2] ?? 'good';
const live = which === 'live';
mkdirSync(join(root, 'data'), { recursive: true });
const seed = readSeed(join(root, 'registry'));
let model: Model = which === 'hostile' ? hostileModel : goodModel;
if (live) {
  const router = new FreeTierRouter(openDb(join(root, 'data', 'model-usage.sqlite')), callLive, process.env);
  const table = seed.find((s) => s.kind === 'models')!.body as Parameters<FreeTierRouter['available']>[0];
  if (router.available(table).length === 0) { console.error('No model keys are set. Put at least one in .env (see registry/models/models.yaml).'); process.exit(1); }
  model = router;
}
const people = [...worldPeople().slice(0, arg('--people', Infinity)), ...inventedTeams(arg('--teams', live ? 0 : 30))];
// A live run keeps its database: it is the trace of what each agent saw, did and why.
const dbPath = file('--db') ?? (live ? join(root, 'data', 'market-live.sqlite') : undefined);
if (dbPath) for (const end of ['', '-wal', '-shm']) rmSync(dbPath + end, { force: true });
const name = file('--record');
const r = await runMarket({ ...(name ? { onWeek: (e, now) => save(`memory/${name}/week-${now / (7 * 86_400_000)}.json`, `${JSON.stringify(memoryOf(e.db, SESSION, now), null, 1)}\n`) } : {}), model, people, seed, live, ...(dbPath ? { dbPath } : {}), ...(live ? { log: (m, x) => {
  console.error(m, JSON.stringify(x));
  // Waiting does not fix a rejected key.
  if (/invalid api key/i.test(String(x?.reason))) process.exit(1);
} } : {}), days: arg('--days', 28) });
console.log(JSON.stringify(r.summary, null, 2));
for (const v of r.violations.slice(0, 15)) console.log('VIOLATION', v);
const steps = r.engine.db.prepare("SELECT e.event_key, json_extract(e.body,'$.type') type, s.agent, s.turn, s.model, s.input_tokens, s.output_tokens, s.tool_results FROM step s JOIN event e ON e.seq=s.event_seq ORDER BY s.seq").all();
writeFileSync(file('--out') ?? join(root, 'data', `market-${which}.json`), JSON.stringify({ summary: r.summary, violations: r.violations, mails: r.mails, steps }, null, 2));
const dead = r.engine.db.prepare("SELECT event_key, error FROM event WHERE state='dead' LIMIT 5").all();
if (dead.length) console.log('FAILED EVENTS', dead);
if (name) {
  record(name, r.engine.db, SESSION, { command: `npm run market -- ${process.argv.slice(2).join(' ')}`, summary: r.summary, violations: r.violations });
}
process.exitCode = r.violations.length || dead.length ? 1 : 0;
