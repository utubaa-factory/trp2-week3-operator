import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createApp } from '../src/frontdoor/server.ts';
import { setup } from './helpers.ts';

const secret = `whsec_${Buffer.from('test-signing-secret-0123456789ab').toString('base64')}`;
let server: Server;
let url: string;
let engine: ReturnType<typeof setup>['engine'];
let logs: string;
let n = 0;

beforeEach(async () => {
  engine = setup().engine;
  logs = '';
  server = createApp({ engine, secret, info: { name: 'op', version: '1' }, log: (m, x) => { logs += JSON.stringify([m, x]); } }).listen(0);
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});
afterEach(() => new Promise((r) => server.close(r)));

async function call(tool: string, args: object, o: { id?: string; key?: string } = {}) {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: args } });
  const id = o.id ?? `msg-${++n}`;
  const ts = String(Math.floor(Date.now() / 1000));
  const key = Buffer.from((o.key ?? secret).slice(6), 'base64');
  const sig = createHmac('sha256', key).update(`${id}.${ts}.${body}`).digest('base64');
  const res = await fetch(url, {
    method: 'POST', body,
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'webhook-id': id, 'webhook-timestamp': ts, 'webhook-signature': `v1,${sig}` },
  });
  const json = (await res.json()) as { result?: { isError?: boolean; structuredContent?: Record<string, unknown> } };
  return { status: res.status, out: json.result?.structuredContent, isError: json.result?.isError };
}

it('runs a session: describe, start, deliver twice, status, stop', async () => {
  expect((await call('describe', {})).out).toMatchObject({ ok: true, contract: 'operator' });
  const start = { run_id: 'r9', brief: 'sell', mcp: { headers: { authorization: 'Bearer world-token-xyz' } } };
  expect((await call('start_session', start)).out).toMatchObject({ accepted: true, session_id: 'r9' });
  const ev = { session_id: 'r9', event: { event_id: 'ev-1', type: 'mail' }, virtual_now: '2027-01-19T08:00:00Z' };
  const first = await call('deliver', ev);
  expect((await call('deliver', ev)).out).toEqual(first.out);
  expect((await call('status', { session_id: 'r9' })).out).toMatchObject({ state: 'running', events: { pending: 2 } });
  expect((await call('stop', { session_id: 'r9', reason: 'owner' })).out).toMatchObject({ stopped: true, state: 'stopped' });
  expect(engine.sessions.get('r9')!.virtual_ms).toBe(Date.parse('2027-01-19T08:00:00Z'));
  expect(logs).not.toContain('world-token-xyz');
});
it('treats a retried message without an event id as the same event', async () => {
  await call('deliver', { session_id: 'run-1', x: 1 }, { id: 'same' });
  await call('deliver', { session_id: 'run-1', x: 1 }, { id: 'same' });
  expect(engine.counts('run-1').events).toEqual({ pending: 1 });
});
it('refuses a wrong signature and an unknown session', async () => {
  const other = `whsec_${Buffer.from('another-secret-0123456789abcdef0').toString('base64')}`;
  expect((await call('describe', {}, { key: other })).status).toBe(401);
  expect((await call('deliver', { session_id: 'nope', event_id: 'e' })).isError).toBe(true);
});
