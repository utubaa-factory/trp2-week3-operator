// Real process: accept an event, kill without warning, restart, confirm it is still there. Usage: node test/restart.smoke.mjs
import { spawn } from 'node:child_process';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const secret = randomBytes(24).toString('hex'), dir = mkdtempSync(join(tmpdir(), 'op-')), PORT = '18473';
const boot = async () => {
  const p = spawn(process.execPath, ['--import', 'tsx', 'src/main.ts'], { env: { ...process.env, OPERATOR_SIGNING_SECRET: secret, PORT, DB_PATH: join(dir, 'o.sqlite') }, stdio: ['ignore', 'pipe', 'inherit'] });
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
  await call('start_session', { run_id: 'r1' });
  await call('deliver', { session_id: 'r1', event_id: 'e1' });
  await kill(p); p = await boot();
  await call('deliver', { session_id: 'r1', event_id: 'e1' });
  const s = await call('status', { session_id: 'r1' });
  if (s.state !== 'running' || Object.values(s.events).reduce((a, b) => a + b, 0) !== 2) throw new Error(JSON.stringify(s));
  await call('stop', { session_id: 'r1' });
  await kill(p); p = await boot();
  const t = await call('status', { session_id: 'r1' });
  if (t.state !== 'stopped') throw new Error('stop was lost: ' + JSON.stringify(t));
  console.log('ok: event and stop both survive a hard kill');
} finally { await kill(p); rmSync(dir, { recursive: true, force: true }); }
