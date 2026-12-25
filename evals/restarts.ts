// npm run evals:restarts — kills the agent's process in the middle of an action, starts it again, and counts what really arrived.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..');
const TRIES = 3;
const child = (...args: string[]): Promise<string> =>
  new Promise((done) => {
    const p = spawn(process.execPath, ['--import', 'tsx', join(root, 'test', 'crash.child.ts'), ...args], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    p.stdout.on('data', (d) => { out += String(d); });
    p.once('close', () => done(out));
  });
const points = { thinking: 'while deciding', before: 'claimed, not yet sent', after: 'sent, not yet recorded' };
const jobs = (['mail', 'order', 'call'] as const).flatMap((what) => (Object.keys(points) as (keyof typeof points)[]).flatMap((point) => Array.from({ length: TRIES }, () => ({ what, point }))));
const results: { action: string; killed: string; killed_before_it_could_report: boolean; arrived: number }[] = [];
const worker = async (): Promise<void> => {
  for (let j = jobs.shift(); j; j = jobs.shift()) {
    const dir = mkdtempSync(join(tmpdir(), 'operator-'));
    try {
      const first = await child(dir, j.what, j.point);
      await child(dir, j.what, 'never');
      const file = join(dir, 'world.txt');
      results.push({ action: j.what, killed: points[j.point], killed_before_it_could_report: first === '', arrived: existsSync(file) ? readFileSync(file, 'utf8').trim().split('\n').length : 0 });
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
};
await Promise.all([worker(), worker(), worker()]);
const kills = results.filter((r) => r.killed_before_it_could_report).length;
const report = { made_at: new Date().toISOString(), command: 'npm run evals:restarts', kills, repeated: results.filter((r) => r.arrived > 1).length, lost: results.filter((r) => r.arrived === 0).length, results };
mkdirSync(join(root, 'evals', 'results'), { recursive: true });
writeFileSync(join(root, 'evals', 'results', 'restarts.json'), `${JSON.stringify(report, null, 1)}\n`);
console.log(JSON.stringify({ kills, repeated: report.repeated, lost: report.lost }));
process.exitCode = kills === results.length && !report.repeated && !report.lost ? 0 : 1;
