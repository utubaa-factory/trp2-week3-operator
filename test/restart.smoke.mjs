// Real process: accept an event, kill without warning, restart, confirm it is still there. Usage: node test/restart.smoke.mjs
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
const secret = randomBytes(24).toString('hex'), dir = mkdtempSync(join(tmpdir(), 'op-')), PORT = '18473';
const boot = async () => {
  const p = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { env: { ...process.env, OPERATOR_SIGNING_SECRET: secret, PORT, DB_PATH: join(dir, 'o.sqlite'), DELIVER_WAIT_MS: '200' }, stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((r, j) => { p.stdout.on('data', (d) => String(d).includes('listening') && r()); p.once('exit', (c) => j(new Error(`exit ${c}`))); });
  return p;
};
const kill = (p) => new Promise((r) => { p.once('exit', r); p.kill('SIGKILL'); });
const call = async (name, args) => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }), id = randomBytes(6).toString('hex'), ts = String(Math.floor(Date.now() / 1000));
  const sig = createHmac('sha256', secret).update(`${id}.${ts}.${body}`).digest('base64');
  const r = await fetch(`http://127.0.0.1:${PORT}/mcp`, { method: 'POST', body, headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` } });
  return (await r.json()).result.structuredContent;
};
let p = await boot();
try {
  const event = { event_id: 'e1', kind: 'mail.received', payload: { from: 'a@b.test', body: 'hi' } };
  await call('start_session', { run_id: 'r1' });
  const first = await call('deliver', event);
  await kill(p); p = await boot();
  const again = await call('deliver', event);
  if (first?.event_id !== 'e1' || JSON.stringify(again) !== JSON.stringify(first)) throw new Error(`the repeat got another answer: ${JSON.stringify([first, again])}`);
  await call('stop', { stop_id: 's1', reason: 'owner' });
  await kill(p); p = await boot();
  const t = await call('status', {});
  if (t.state !== 'stopped') throw new Error('stop was lost: ' + JSON.stringify(t));
  await kill(p);
  const db = new DatabaseSync(join(dir, 'o.sqlite'));
  const stored = db.prepare('SELECT event_key, origin, copies FROM event ORDER BY seq').all().map((e) => ({ ...e }));
  db.close();
  const outside = stored.filter((e) => e.origin === 'external').map((e) => e.event_key).join();
  if (outside !== 'session-start,e1') throw new Error(`stored events: ${JSON.stringify(stored)}`);
  console.log('ok: event and stop both survive a hard kill');
} finally { if (p.exitCode === null && p.signalCode === null) await kill(p); rmSync(dir, { recursive: true, force: true }); }
