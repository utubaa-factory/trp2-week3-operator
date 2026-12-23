import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { root } from './paths.ts';

/** The demos the console may start. All scripted: a visitor can never spend the owner's model limits. */
export const DEMOS = ['good', 'hostile', 'restart'] as const;
export type Demo = (typeof DEMOS)[number];
export const isDemo = (x: unknown): x is Demo => DEMOS.includes(x as Demo);

export type Run = {
  id: string;
  /** recorded: a real-model run that was made elsewhere and copied in. */
  kind: Demo | 'recorded';
  state: 'running' | 'passed' | 'failed' | 'interrupted';
  started_at: string; ms?: number; output?: string;
  summary?: Record<string, unknown>; violations?: string[];
};
export type Launch = (kind: Demo, dir: string) => Promise<{ code: number; output: string }>;

const LIMIT_MS = 5 * 60_000;
const KEEP = 2;

/** Starts a demo as its own process, without any of our secrets in its environment. */
export const launchDemo: Launch = (kind, dir) =>
  new Promise((resolve) => {
    const args = kind === 'restart' ? ['test/restart.smoke.mjs'] : ['--import', 'tsx', 'sim/run.ts', kind, '--db', join(dir, 'run.sqlite'), '--out', join(dir, 'market.json')];
    const env = Object.fromEntries(['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'HOME'].flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : [])));
    const p = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: LIMIT_MS, killSignal: 'SIGKILL' });
    let output = '';
    const add = (d: Buffer): void => { output = (output + String(d)).slice(-4000); };
    p.stdout.on('data', add);
    p.stderr.on('data', add);
    p.once('error', (e) => resolve({ code: 1, output: e.message }));
    p.once('close', (code) => resolve({ code: code ?? 1, output: output.trim() }));
  });

export class Runs {
  private active: string | null = null;
  constructor(private dir: string, private launch: Launch = launchDemo) {
    mkdirSync(dir, { recursive: true });
  }

  /** Newest first. A run that says it is running, but is not ours, was cut off by a restart. */
  list(): Run[] {
    return readdirSync(this.dir)
      .flatMap((id) => {
        const file = join(this.dir, id, 'result.json');
        if (!existsSync(file)) return [];
        const r = JSON.parse(readFileSync(file, 'utf8')) as Omit<Run, 'id'>;
        return [{ ...r, id, state: r.state === 'running' && id !== this.active ? ('interrupted' as const) : r.state }];
      })
      .sort((a, b) => b.started_at.localeCompare(a.started_at));
  }

  /** The database of a listed run. Looking it up in the list, not by path, keeps every other file out of reach. */
  dbOf(id: string): string | null {
    const file = this.list().some((r) => r.id === id) ? join(this.dir, id, 'run.sqlite') : null;
    return file && existsSync(file) ? file : null;
  }

  start(kind: Demo): Run | null {
    if (this.active) return null;
    const at = new Date();
    const id = `${kind}-${at.getTime()}`;
    const dir = join(this.dir, id);
    mkdirSync(dir);
    const first = { kind, state: 'running' as const, started_at: at.toISOString() };
    this.save(id, first);
    this.active = id;
    void this.launch(kind, dir)
      .then(({ code, output }) => {
        const out = join(dir, 'market.json');
        const market = existsSync(out) ? (JSON.parse(readFileSync(out, 'utf8')) as Pick<Run, 'summary' | 'violations'>) : {};
        this.save(id, { ...first, state: code === 0 ? 'passed' : 'failed', ms: Date.now() - at.getTime(), ...(kind === 'restart' || code !== 0 ? { output } : {}), ...(market.summary ? { summary: market.summary, violations: market.violations ?? [] } : {}) });
      })
      .catch((e: unknown) => this.save(id, { ...first, state: 'failed', output: String(e) }))
      .finally(() => {
        this.active = null;
        for (const old of this.list().filter((r) => r.kind === kind).slice(KEEP)) rmSync(join(this.dir, old.id), { recursive: true, force: true });
      });
    return { id, ...first };
  }

  private save(id: string, r: Omit<Run, 'id'>): void {
    const file = join(this.dir, id, 'result.json');
    writeFileSync(`${file}.new`, JSON.stringify(r));
    renameSync(`${file}.new`, file);
  }
}
