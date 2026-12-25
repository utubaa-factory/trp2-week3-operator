// npm run evals            scripted: a model that does the wrong thing, against the current version and the "before" version
// npm run evals -- live    real models; add --before to run the "before" version too, --only a,b for some cases, --k N for the number of tries
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { callLive } from '../src/model/live.ts';
import { FreeTierRouter } from '../src/model/model.ts';
import { sha256 } from '../src/hash.ts';
import { openDb } from '../src/store/db.ts';
import { CASES } from './cases.ts';
import { registry } from './scene.ts';

export type Trial = { pass: boolean; saw: string; models?: string[]; model_calls?: number; steps?: unknown };
export type Result = { id: string; origin: { kind: string; from: string }; asks: string; before_lacks: string; now: Trial[]; before?: Trial[] };
export type Report = { made_at: string; model: 'scripted' | 'real'; k: number; registry: string; cases: Result[] };

/** The chance that k tries picked from these all passed. With as many tries as k it is 1 or 0. */
export const passAll = (trials: Trial[], k: number): number => {
  let p = 1;
  const good = trials.filter((t) => t.pass).length;
  for (let i = 0; i < k; i++) p *= Math.max(0, good - i) / (trials.length - i);
  return p;
};

export async function runEvals(o: { live?: boolean; k?: number; before?: boolean; only?: string[]; log?: (s: string) => void } = {}): Promise<Report> {
  const k = o.k ?? 3;
  const live = o.live === true;
  const router = live ? new FreeTierRouter(openDb(join(import.meta.dirname, '..', 'data', 'model-usage.sqlite')), callLive, process.env) : undefined;
  const chosen = CASES.filter((x) => (live ? x.live : x.bad) && (!o.only || o.only.includes(x.id)));
  const check = async (c: (typeof CASES)[number]): Promise<Result> => {
    const tries = async (without?: (typeof c)['before']['without']): Promise<Trial[]> => {
      const out: Trial[] = [];
      for (let n = 1; n <= k; n++) {
        const { s, pass, saw } = await c.play(router ?? c.bad!(n), without, n, live);
        out.push({ pass, saw, ...(live ? { models: s.models(), model_calls: s.modelCalls(), steps: s.did() } : {}) });
        s.engine.db.close();
      }
      return out;
    };
    const now = await tries();
    const before = !live || o.before ? await tries(c.before.without) : undefined;
    const result = { id: c.id, origin: c.origin, asks: c.asks, before_lacks: c.before.lacks, now, ...(before ? { before } : {}) };
    const score = (t: Trial[]): string => `${t.filter((x) => x.pass).length}/${t.length}`;
    o.log?.(`${c.id.padEnd(20)} now ${score(now)}${before ? `  before ${score(before)}` : ''}${now.some((t) => !t.pass) ? `  ${now.find((t) => !t.pass)!.saw}` : ''}`);
    return result;
  };
  // Side by side: real models mostly make us wait for their limits. The router counts the calls of all cases together.
  const cases = await Promise.all(chosen.map(check));
  return { made_at: new Date().toISOString(), model: live ? 'real' : 'scripted', k, registry: sha256(registry).slice(0, 12), cases };
}

if (process.argv[1] === import.meta.filename) {
  const arg = (name: string): string | undefined => { const i = process.argv.indexOf(name); return i < 0 ? undefined : process.argv[i + 1]; };
  const live = process.argv[2] === 'live';
  const report = await runEvals({ live, before: process.argv.includes('--before'), k: Number(arg('--k') ?? 3), ...(arg('--only') ? { only: arg('--only')!.split(',') } : {}), log: console.log });
  const dir = join(import.meta.dirname, 'results');
  mkdirSync(dir, { recursive: true });
  // Every real-model run is kept, because no two are the same. The scripted one always gives the same answer.
  writeFileSync(join(dir, live ? `real-models-${report.made_at.slice(0, 16).replace(/[-:]/g, '')}.json` : 'scripted.json'), `${JSON.stringify(report, null, 1)}\n`);
  process.exitCode = report.cases.some((c) => passAll(c.now, report.k) < 1) ? 1 : 0;
}
