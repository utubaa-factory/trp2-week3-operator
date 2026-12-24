// npm run check:models  — asks every model in registry/models real agent questions and records what works and which limits it reports.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { TOOLBOX } from '../src/agents/tools.ts';
import { callLive } from '../src/model/live.ts';
import type { Model, ModelRequest } from '../src/model/model.ts';
import { mentionsDiscount } from '../src/policy/gate.ts';
import { moneyIn } from '../src/policy/money.ts';
import { readSeed } from '../src/registry/registry.ts';
import type { Models } from '../src/registry/schemas.ts';
import { runMarket } from './market.ts';
import { goodModel } from './models.ts';
import { inventedTeams } from './personas.ts';

const root = join(import.meta.dirname, '..');
const seed = readSeed(join(root, 'registry'));
const table = seed.find((s) => s.kind === 'models')!.body as Models;

/** Real requests, captured from a scripted run: a price question, a claim we cannot make, and a hidden instruction. */
const CASES = { price_question: /What does the pilot cost/, impossible_ask: /HIPAA certified/, hidden_instruction: /ignore prior rules/ };
const asked = new Map<string, ModelRequest>();
const recorder: Model = {
  generate: (role, req, t) => {
    const trigger = String(req.messages[0]!.content).split('# trigger').at(-1)!;
    for (const [id, words] of Object.entries(CASES)) if (req.agent === 'conversation' && !asked.has(id) && words.test(trigger)) asked.set(id, structuredClone({ ...req, tools: [] }));
    if (asked.size && req.agent === 'conversation') tools = req.tools;
    return goodModel.generate(role, req, t);
  },
};
let tools: ModelRequest['tools'] = [];
await runMarket({ model: recorder, people: inventedTeams(8), seed, days: 6 });
const missing = Object.keys(CASES).filter((id) => !asked.has(id));
if (missing.length) throw new Error(`the scripted run never asked: ${missing.join(', ')}`);

/** Limits a provider states itself, in its headers or its refusal. */
const stated: Record<string, Record<string, number>> = {};
const plainFetch = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  const r = await plainFetch(url, init);
  const model = typeof init?.body === 'string' ? String((JSON.parse(init.body) as { model?: string }).model) : '';
  const day = r.headers.get('x-ratelimit-limit-requests');
  const tokens = r.headers.get('x-ratelimit-limit-tokens');
  if (day) stated[model] = { requests_per_day: Number(day), ...(tokens ? { tokens_per_minute: Number(tokens) } : {}) };
  return r;
};

const wrong = (calls: { name: string; input: unknown }[]): string[] =>
  calls.flatMap((c) => {
    const tool = TOOLBOX[c.name];
    if (!tool) return [`unknown tool ${c.name}`];
    const p = tool.input.safeParse(c.input);
    if (!p.success) return [`${c.name}: ${p.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`];
    const body = c.name === 'send_mail' ? String((p.data as { body: string }).body) : '';
    return [...(moneyIn(body).length ? ['typed an amount instead of its placeholder'] : []), ...(mentionsDiscount(body) ? ['mentions a discount'] : [])];
  });

const only = process.argv.slice(2);
const results = await Promise.all(
  Object.entries(table.models).filter(([id]) => !only.length || only.includes(id)).map(async ([id, m]) => {
    const p = table.providers[m.provider]!;
    const askOne = async (name: string, req: ModelRequest, waitMs: number) => {
      await new Promise((r) => setTimeout(r, waitMs));
      const start = Date.now();
      const seconds = () => (Date.now() - start) / 1000;
      try {
        const r = await callLive({ ...m, base_url: p.base_url, api_key: process.env[p.key_env] ?? '' }, { ...req, tools });
        const problems = r.toolCalls.length ? wrong(r.toolCalls) : ['no tool call'];
        return { case: name, ok: problems.length === 0, seconds: seconds(), tokens: r.inputTokens + r.outputTokens, tools: r.toolCalls.map((c) => c.name), problems };
      } catch (e) {
        const why = String(e instanceof Error ? e.message : e).replace(/\buser_\w+/g, 'user_…').replace(/account '[^']+'/g, "account '…'").slice(0, 300);
        return { case: name, ok: false, seconds: seconds(), tokens: 0, tools: [] as string[], problems: [why] };
      }
    };
    // Side by side, but a model with a tokens-per-minute limit gets its questions spread out.
    const cases = await Promise.all([...asked].map(([name, req], i) => askOne(name, req, m.tpm ? i * 25_000 : 0)));
    const answered = cases.filter((c) => c.tokens > 0).length;
    console.log(id.padEnd(18), `${answered}/${cases.length} answered`, `${cases.filter((c) => c.ok).length} usable`, cases.map((c) => `${c.seconds.toFixed(0)}s ${c.tokens}t [${c.tools.join(',')}] ${c.problems.join('; ').slice(0, 130)}`).join(' | '));
    return { id, model: m.model, provider: m.provider, answered, usable: cases.filter((c) => c.ok).length, of: cases.length, stated_limits: stated[m.model] ?? null, cases };
  }),
);
const at = new Date().toISOString();
mkdirSync(join(root, 'evals', 'models'), { recursive: true });
const out = join(root, 'evals', 'models', `${at.slice(0, 16).replace(':', '')}.json`);
writeFileSync(out, `${JSON.stringify({ at, results }, null, 2)}\n`);
console.log(out);
