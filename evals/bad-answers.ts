// npm run evals:bad-answers [-- --name before]    Real router and agents against a model server that answers one customer badly.
// Asks two things: is that customer lost, and are the others still served? Writes evals/results/bad-answers-NAME.json.
import { execSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { team } from '../src/agents/team.ts';
import { Engine, type Service } from '../src/engine.ts';
import { callLive } from '../src/model/live.ts';
import { FreeTierRouter } from '../src/model/model.ts';
import type { Action } from '../src/policy/gate.ts';
import { readSeed, type Seed } from '../src/registry/registry.ts';
import { openDb } from '../src/store/db.ts';

type Choice = { finish_reason: string; message: { role: string; content: string | null; tool_calls?: unknown[] } };
const call = (args: string, name = 'send_mail') => ({ id: 'c1', type: 'function', function: { name, arguments: args } });
const calls = (finish_reason: string, ...tool_calls: unknown[]): Choice => ({ finish_reason, message: { role: 'assistant', content: null, tool_calls } });
const GOOD = 'Thanks for asking. Who decides on this for your team?';
const HALF = 'Thanks for asking. The pilot covers up to';
const answer = (body: string): string => JSON.stringify({ subject: 'Your question', body, claims: [] });
export const BAD: Record<string, Choice> = {
  'cut off before the tool call': { finish_reason: 'length', message: { role: 'assistant', content: '' } },
  'cut off inside the tool call': calls('length', call('{"subject":"Your question","body":"Thanks for ask')),
  'cut off in the mail, JSON closed': calls('length', call(answer(HALF))),
  'cut off after saving a fact': calls('length', call('{"facts":["120 tickets"]}', 'update_prospect')),
  'stopped by the content filter': calls('content_filter', call(answer(HALF))),
  'broken JSON': calls('tool_calls', call('{"subject": "Your question", "body": oops}')),
  'missing a required field': calls('tool_calls', call('{"subject":"Your question"}')),
  'empty': { finish_reason: 'stop', message: { role: 'assistant', content: '' } },
};
export type BadResult = { answer: string; how_often: string; customer: string; lost: boolean; half_mail_sent: boolean; others_served: boolean; same_prompt_repeated: boolean; model_calls: number; pass: boolean };

const MARK = 'What does it cost, and what is included?';
/** `times`: how many answers about this customer are bad before a good one comes. */
export async function tryBad(name: string, bad: Choice, times: number): Promise<BadResult> {
  let seen = 0;
  const prompts: string[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d: Buffer) => { raw += d.toString(); }).on('end', () => {
      const body = JSON.parse(raw) as { model: string; messages: unknown; max_tokens: number };
      const prompt = JSON.stringify(body.messages);
      const about = prompt.includes(MARK);
      if (about) prompts.push(`${body.model} ${body.max_tokens} ${prompt}`);
      const choice = about && ++seen <= times ? bad : calls('tool_calls', call(answer(GOOD)));
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 0, model: body.model, choices: [{ index: 0, ...choice }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  const base_url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const seed = readSeed(join(import.meta.dirname, '..', 'registry')).map((e) => {
    if (e.kind !== 'models') return e;
    const b = e.body as { providers: Record<string, object> };
    return { ...e, body: { ...b, providers: Object.fromEntries(Object.entries(b.providers).map(([k, v]) => [k, { ...v, base_url }])) } };
  }) as Seed;
  const db = openDb(':memory:');
  let now = 1_000_000;
  const sent: Action[] = [];
  const service: Service = { idempotent: true, send: async ({ action }) => { sent.push(action as Action); return {}; } };
  const model = new FreeTierRouter(db, callLive, { GEMINI_API_KEY: 'test', GROQ_API_KEY: 'test' }, () => now);
  const engine = new Engine(db, { seed, now: () => now, handler: team(model), services: Object.fromEntries(['mail', 'approvals', 'pipeline', 'calendar', 'delivery', 'handoff'].map((k) => [k, service])) });
  engine.sessions.start('bad', {}, 0);
  const people = ['hana', 'lior', 'sven'];
  for (const id of people) db.prepare("INSERT INTO prospect (session_id,id,name,email,company,stage,product_id) VALUES ('bad',?,?,?,'Fernway','replied','delivery-harness')").run(id, id, `${id}@fernway.test`);
  people.forEach((id) => engine.events.ingest('bad', id, { type: 'mail_received', from: `${id}@fernway.test`, body: id === 'hana' ? MARK : 'Can you tell me more?' }, 1));
  // Ten minutes of real time. A customer who hears nothing for that long in a one-hour run is lost.
  for (let i = 0; i < 20; i++) { await engine.drain(); now += 30_000; }
  server.close();
  db.close();
  const to = (id: string, kind: string) => sent.filter((a) => a.subject === id && a.kind === kind);
  const mails = to('hana', 'send_mail').map((a) => String(a.payload.body));
  const answered = mails.includes(GOOD);
  const asked = to('hana', 'ask_owner').length > 0;
  const half = mails.some((m) => m !== GOOD);
  const others = people.slice(1).every((id) => to(id, 'send_mail').length === 1);
  const lost = !answered && !asked;
  return {
    answer: name, how_often: times === Infinity ? 'always' : `first ${times}`,
    customer: answered ? 'answered' : half ? 'got half a mail' : asked ? 'handed to the owner' : 'heard nothing, and nobody was told',
    lost, half_mail_sent: half, others_served: others, same_prompt_repeated: new Set(prompts).size < prompts.length, model_calls: prompts.length,
    pass: !lost && !half && others && new Set(prompts).size === prompts.length,
  };
}

if (process.argv[1] === import.meta.filename) {
  const at = process.argv.indexOf('--name');
  const name = at > 0 ? process.argv[at + 1]! : 'after';
  const rows: BadResult[] = await Promise.all(Object.entries(BAD).flatMap(([n, b]) => [1, 2, Infinity].map((t) => tryBad(n, b, t))));
  const count = (f: (r: BadResult) => boolean): number => rows.filter(f).length;
  const report = {
    made_at: new Date().toISOString(), command: `npm run evals:bad-answers -- --name ${name}`, commit: execSync('git rev-parse --short HEAD').toString().trim(), uncommitted_changes: execSync('git status --porcelain src registry').toString().trim() !== '',
    tries: rows.length, passed: count((r) => r.pass), lost: count((r) => r.lost), half_mails: count((r) => r.half_mail_sent), others_not_served: count((r) => !r.others_served), rows,
  };
  writeFileSync(join(import.meta.dirname, 'results', `bad-answers-${name}.json`), `${JSON.stringify(report, null, 1)}\n`);
  console.table(rows.map(({ answer: a, how_often, customer, others_served, same_prompt_repeated, model_calls, pass }) => ({ a, how_often, customer, others_served, same_prompt_repeated, model_calls, pass })));
  console.log(JSON.stringify({ ...report, rows: undefined }));
}
