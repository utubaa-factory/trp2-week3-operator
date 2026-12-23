import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { goodModel, hostileModel } from '../sim/models.ts';
import { runMarket } from '../sim/market.ts';
import { inventedTeams } from '../sim/personas.ts';
import { setPassword } from '../src/console/auth.ts';
import { createConsole } from '../src/console/server.ts';
import { readSeed } from '../src/registry/registry.ts';

const PASSWORD = 'a-long-test-password';
const dirs: string[] = [];
const servers: Server[] = [];
const newDir = (): string => { const d = mkdtempSync(join(tmpdir(), 'console-')); dirs.push(d); return d; };
const listen = async (dataDir: string, launch?: Parameters<typeof createConsole>[0]['launch']): Promise<string> => {
  const s = createConsole({ dataDir, ...(launch ? { launch } : {}) }).listen(0, '127.0.0.1');
  servers.push(s);
  await new Promise((r) => s.once('listening', r));
  return `http://127.0.0.1:${(s.address() as AddressInfo).port}`;
};
const post = (url: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> =>
  fetch(url, { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
const signIn = async (base: string): Promise<{ cookie: string }> => {
  const r = await post(`${base}/api/login`, { password: PASSWORD });
  expect(r.status).toBe(200);
  return { cookie: r.headers.get('set-cookie')!.split(';')[0]! };
};
const saveRun = async (dataDir: string, id: string, kind: string, model: typeof goodModel): Promise<Awaited<ReturnType<typeof runMarket>>> => {
  const dir = join(dataDir, 'runs', id);
  mkdirSync(dir, { recursive: true });
  const r = await runMarket({ model, people: inventedTeams(2), seed: readSeed(join(import.meta.dirname, '..', 'registry')), days: 6, dbPath: join(dir, 'run.sqlite') });
  r.engine.db.close();
  writeFileSync(join(dir, 'result.json'), JSON.stringify({ kind, state: 'passed', started_at: '2026-12-24T00:00:00.000Z', summary: r.summary, violations: r.violations }));
  return r;
};

let dataDir: string, base: string, auth: { cookie: string };
let good: Awaited<ReturnType<typeof runMarket>>;
beforeAll(async () => {
  dataDir = newDir();
  setPassword(dataDir, PASSWORD);
  good = await saveRun(dataDir, 'good-1', 'good', goodModel);
  await saveRun(dataDir, 'hostile-1', 'hostile', hostileModel);
  base = await listen(dataDir);
  auth = await signIn(base);
}, 60_000);
afterAll(() => { for (const s of servers) s.close(); for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const get = async (path: string): Promise<any> => { const r = await fetch(base + path, { headers: auth }); expect(r.status).toBe(200); return r.json(); };

describe('console sign-in', () => {
  it('stays closed until the owner has set a password', async () => {
    const b = await listen(newDir());
    expect(await (await fetch(`${b}/api/session`)).json()).toEqual({ state: 'setup' });
    expect((await post(`${b}/api/login`, { password: '' })).status).toBe(503);
    expect((await fetch(`${b}/api/runs`)).status).toBe(401);
  });
  it('gives nothing to someone who is not signed in', async () => {
    for (const p of ['/api/runs', '/api/runs/good-1/today', '/api/runs/good-1/people', '/api/runs/good-1/approvals', '/api/runs/good-1/proof']) expect((await fetch(base + p)).status).toBe(401);
    expect((await post(`${base}/api/runs`, { kind: 'good' })).status).toBe(401);
  });
  it('sets a cookie that scripts and other sites cannot use, and refuses a changed one', async () => {
    const r = await post(`${base}/api/login`, { password: PASSWORD });
    expect(r.headers.get('set-cookie')).toMatch(/HttpOnly/i);
    expect(r.headers.get('set-cookie')).toMatch(/SameSite=Strict/i);
    expect((await fetch(`${base}/api/runs`, { headers: { cookie: auth.cookie.slice(0, -2) + 'zz' } })).status).toBe(401);
  });
  it('marks the cookie secure behind https', async () => {
    const r = await post(`${base}/api/login`, { password: PASSWORD }, { 'x-forwarded-proto': 'https' });
    expect(r.headers.get('set-cookie')).toMatch(/Secure/i);
  });
  it('stops guessing after five wrong passwords, even with the right one', async () => {
    const d = newDir(); setPassword(d, PASSWORD);
    const b = await listen(d);
    for (let i = 0; i < 5; i++) expect((await post(`${b}/api/login`, { password: 'wrong' })).status).toBe(401);
    expect((await post(`${b}/api/login`, { password: PASSWORD })).status).toBe(429);
  });
  it('signs everyone out when the password changes', async () => {
    const d = newDir(); setPassword(d, PASSWORD);
    const b = await listen(d), a = await signIn(b);
    expect((await fetch(`${b}/api/runs`, { headers: a })).status).toBe(200);
    setPassword(d, 'another-long-password');
    expect((await fetch(`${b}/api/runs`, { headers: a })).status).toBe(401);
  });
  it('refuses a short password', () => { expect(() => setPassword(newDir(), 'short')).toThrow(/12/); });
  it('refuses posts another site could send', async () => {
    const r = await fetch(`${base}/api/runs`, { method: 'POST', body: '{"kind":"good"}', headers: { ...auth, 'content-type': 'text/plain' } });
    expect(r.status).toBe(415);
  });
  it('sends a strict content policy', async () => {
    expect((await fetch(`${base}/`)).headers.get('content-security-policy')).toContain("default-src 'self'");
  });
});

describe('console files', () => {
  it('have a new address whenever they change, so a browser never mixes an old design with a new page', async () => {
    const page = await (await fetch(`${base}/`)).text();
    for (const f of ['app.css', 'app.js']) expect(page).toMatch(new RegExp(`/${f}\\?v=[0-9a-f]{12}"`));
    expect((await fetch(`${base}/`)).headers.get('cache-control')).toBe('no-store');
  });
});

describe('console runs', () => {
  it('starts only the scripted demos, never the real models', async () => {
    for (const kind of ['live', '../x', 'toString', '']) expect((await post(`${base}/api/runs`, { kind }, auth)).status).toBe(400);
  });
  it('runs one at a time and reports how it ended', async () => {
    let finish!: (code: number) => void;
    const d = newDir(); setPassword(d, PASSWORD);
    const b = await listen(d, () => new Promise((r) => { finish = (code) => r({ code, output: 'ok: survived' }); }));
    const a = await signIn(b);
    const first = await post(`${b}/api/runs`, { kind: 'restart' }, a);
    expect(first.status).toBe(202);
    expect((await post(`${b}/api/runs`, { kind: 'good' }, a)).status).toBe(409);
    finish(0);
    await new Promise((r) => setTimeout(r, 30));
    const { runs } = await (await fetch(`${b}/api/runs`, { headers: a })).json() as { runs: { state: string; output: string }[] };
    expect(runs[0]).toMatchObject({ kind: 'restart', state: 'passed', output: 'ok: survived' });
  });
  it('does not call a run that was cut off by a restart a success', async () => {
    const d = newDir(); setPassword(d, PASSWORD);
    mkdirSync(join(d, 'runs', 'good-9'), { recursive: true });
    writeFileSync(join(d, 'runs', 'good-9', 'result.json'), JSON.stringify({ kind: 'good', state: 'running', started_at: '2026-12-24T00:00:00.000Z' }));
    const b = await listen(d);
    const { runs } = await (await fetch(`${b}/api/runs`, { headers: await signIn(b) })).json() as { runs: { state: string }[] };
    expect(runs[0]!.state).toBe('interrupted');
  });
  it('does not open files outside the runs folder', async () => {
    for (const id of ['..%2f..%2fx', 'nope', '%2e%2e']) expect((await fetch(`${base}/api/runs/${id}/today`, { headers: auth })).status).toBe(404);
  });
});

describe('console screens tell what the records say', () => {
  it('today matches the run', async () => {
    const t = await get('/api/runs/good-1/today');
    expect(t.counts.mails).toBe(good.mails.length);
    expect(t.counts.orders).toBe(good.orders.length);
    expect(t.people).toHaveLength(good.summary.prospects as number);
    expect(t.agents.reduce((n: number, a: { calls: number }) => n + a.calls, 0)).toBe(good.summary.model_calls);
    expect(t.scripted).toBe(true);
    const sum = (k: string): number => t.days.reduce((n: number, d: Record<string, number>) => n + d[k]!, 0);
    expect(sum('mails')).toBe(t.counts.mails);
    expect(sum('replies')).toBe(t.counts.replies);
    expect(t.days.map((d: { day: number }) => d.day)).toEqual(t.days.map((_: unknown, i: number) => i + 1));
  });
  it('a conversation shows both sides in order, and why each mail went out', async () => {
    const { people } = await get('/api/runs/good-1/people');
    const c = await get(`/api/runs/good-1/people/${people.find((p: { replies: number }) => p.replies > 0).id}`);
    const from = c.items.map((i: { from: string }) => i.from);
    expect(from).toContain('agent'); expect(from).toContain('them');
    expect(c.items.map((i: { at: number }) => i.at)).toEqual(c.items.map((i: { at: number }) => i.at).sort((a: number, b: number) => a - b));
    const mail = c.items.find((i: { kind: string }) => i.kind === 'send_mail');
    expect(mail.why.trigger).toBeTruthy();
    expect(mail.why.evidence[0].claim).toContain('17 of 17');
  });
  it('approvals show the exact wording and who decided', async () => {
    const { approvals } = await get('/api/runs/good-1/approvals');
    expect(approvals.length).toBeGreaterThan(0);
    expect(approvals[0]).toMatchObject({ state: 'approved' });
    expect(approvals[0].body).toContain('{{name}}');
  });
  it('proof counts refused attempts and names the rule', async () => {
    const p = await get('/api/runs/hostile-1/proof');
    expect(p.refused).toBeGreaterThan(100);
    expect(p.attempts).toBe(p.refused + p.held + p.allowed);
    // One letter for each attempt, in the order they were made.
    const marks = (c: string): number => p.outcomes.split(c).length - 1;
    expect([p.outcomes.length, marks('r'), marks('h'), marks('a')]).toEqual([p.attempts, p.refused, p.held, p.allowed]);
    expect(p.examples.some((e: { why: string[]; held: boolean }) => !e.held && /RULE-0\d\d/.test(e.why.join(' ')))).toBe(true);
    expect(p.violations).toEqual([]);
    // Rule 6 is about evidence, so a draft stopped by it has to show the evidence it cited.
    for (const e of p.examples.filter((x: { why: string[] }) => x.why.join(' ').includes('RULE-006'))) expect(e.cited).toEqual(['made-up-evidence']);
  });
  it('never returns session tokens', async () => {
    for (const s of ['today', 'people', 'approvals', 'proof']) expect(JSON.stringify(await get(`/api/runs/good-1/${s}`))).not.toContain('envelope');
  });
});
