import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '..');
const start = (script: string, args: string[], env: Record<string, string> = {}) => {
  const p = spawn(process.execPath, ['--import', 'tsx', join(root, script), ...args], { cwd: root, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { out += String(d); });
  const ended = new Promise<string>((r) => p.once('close', () => r(out)));
  return { p, ended, says: async (text: string) => { while (!out.includes(text)) { if (p.exitCode !== null) throw new Error(out); await new Promise((r) => setTimeout(r, 30)); } } };
};
const inTemp = async (fn: (dir: string) => Promise<void>) => {
  const dir = mkdtempSync(join(tmpdir(), 'operator-'));
  try { await fn(dir); } finally { rmSync(dir, { recursive: true, force: true }); }
};
const delivered = (dir: string) => (existsSync(join(dir, 'world.txt')) ? readFileSync(join(dir, 'world.txt'), 'utf8').trim().split('\n').length : 0);

/** Real processes, really killed. Points: while deciding, claimed but not sent, sent but not recorded. */
describe('a process killed in the middle of an action', () => {
  const cases = (['mail', 'order', 'call'] as const).flatMap((what) => [[what, 'thinking', 0], [what, 'before', 0], [what, 'after', 1]] as const);
  it.concurrent.each(cases)('%s, killed at "%s": happens exactly once', (what, point, already) => inTemp(async (dir) => {
    const first = await start('test/crash.child.ts', [dir, what, point]).ended;
    expect(first).toBe(''); // it died before it could report
    expect(delivered(dir)).toBe(already);
    const second = await start('test/crash.child.ts', [dir, what, 'never']).ended;
    expect(JSON.parse(second)).not.toHaveProperty('uncertain');
    // The order needed a yes: one approval, used once, also when the process died between the check and the send.
    expect((JSON.parse(second) as { approvals: string[] }).approvals).toEqual(what === 'order' ? ['used'] : []);
    expect(delivered(dir)).toBe(1);
  }), 60_000);

  it('lets only one process use a database, and frees it when that process is killed', () => inTemp(async (dir) => {
    const env = { OPERATOR_SIGNING_SECRET: 'x'.repeat(24), DB_PATH: join(dir, 'o.sqlite'), PORT: '18474' };
    const a = start('src/main.ts', [], env);
    await a.says('listening');
    const b = start('src/main.ts', [], { ...env, PORT: '18475' });
    const refused = await Promise.race([b.ended, b.says('listening').then(() => 'started')]);
    b.p.kill('SIGKILL');
    a.p.kill('SIGKILL');
    await Promise.all([a.ended, b.ended]);
    expect(refused).toContain('already in use');
    const c = start('src/main.ts', [], env);
    await c.says('listening');
    c.p.kill('SIGKILL');
    await c.ended;
  }), 60_000);
});
