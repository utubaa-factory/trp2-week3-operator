import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/frontdoor/server.ts';
import type { Decision, EngineOptions, Handler } from '../src/engine.ts';
import { fakeMail, mail, setup } from './helpers.ts';

/** operator@1.0.0 as the tutors published it on 24 Dec 2026. Only its own fields may be in an answer: an extra one could be refused. `summary` is its optional field. */
const secret = `whsec_${Buffer.from('test-signing-secret-0123456789ab').toString('base64')}`;
let server: Server;
let url: string;
let engine: ReturnType<typeof setup>['engine'];
let logs: string;
let n = 0;

async function open(o: { decide?: (e: Parameters<Handler>[0]) => Decision | Promise<Decision>; services?: EngineOptions['services']; waitMs?: number } = {}) {
  engine = setup({ now: Date.now, handler: () => async (e) => o.decide?.(e) ?? {}, ...(o.services ? { services: o.services } : {}) }).engine;
  engine.sessions.stop('run-1', 'not part of these tests');
  engine.start(5);
  logs = '';
  server = createApp({ engine, secret, waitMs: o.waitMs ?? 2_000, info: { name: 'op', version: '1' }, log: (m, x) => { logs += JSON.stringify([m, x]); } }).listen(0);
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
}
beforeEach(() => open());
afterEach(async () => { await new Promise((r) => server.close(r)); await engine.close(); });
const reopen = async (o: Parameters<typeof open>[0]) => { await new Promise((r) => server.close(r)); await engine.close(); await open(o); };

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
const begin = (run_id = 'r9', over: object = {}) => call('start_session', {
  run_id, client_name: 'Fernway', brief: 'sell', goal: { text: 'six calls', measure: 'calls' }, virtual_now: '2027-01-04T08:00:00Z',
  world: { mcp_url: 'https://world.test/mcp', operator_token: 'world-token-xyz', expires_at: '2027-02-01T00:00:00Z' }, ...over,
});
const deliver = (event_id: string, kind = 'tick', payload: object = {}, virtual_now = '2027-01-19T08:00:00Z') => call('deliver', { event_id, kind, virtual_now, payload });
const bodies = (run = 'r9') => (engine.db.prepare("SELECT body FROM event WHERE session_id=? AND event_key<>'session-start' ORDER BY seq").all(run) as { body: string }[]).map((r) => JSON.parse(r.body) as Record<string, unknown>);

describe('describe and status', () => {
  it('describe passes the health check', async () => {
    expect((await call('describe', {})).out).toEqual({ contract: 'operator', contract_version: '1', name: 'op', version: '1' });
  });
  it('status works before, during and after a run', async () => {
    engine.db.exec("PRAGMA foreign_keys=OFF; DELETE FROM session WHERE id='run-1'; PRAGMA foreign_keys=ON");
    expect((await call('status', {})).out).toEqual({ state: 'idle' });
    await begin();
    await expect.poll(async () => (await call('status', {})).out).toEqual({ state: 'idle' });
    await call('stop', { stop_id: 's', reason: 'owner', virtual_now: '2027-01-04T09:00:00Z' });
    expect((await call('status', {})).out).toEqual({ state: 'stopped' });
  });
  it('status says working, at once, while an event is being handled', async () => {
    let finish = () => {};
    await reopen({ decide: (e) => (e.event_key === 'e1' ? new Promise<Decision>((r) => { finish = () => r({}); }) : {}) });
    await begin();
    const waiting = deliver('e1', 'mail.received', { from: 'a@b.test', body: 'hi' });
    await expect.poll(async () => (await call('status', {})).out).toEqual({ state: 'working' });
    finish();
    await waiting;
  });
});

describe('start_session', () => {
  it('accepts, and a repeat returns the first answer and does nothing new, even after a stop', async () => {
    expect((await begin()).out).toEqual({ accepted: true });
    await call('stop', { stop_id: 's', reason: 'owner' });
    expect((await begin('r9', { brief: 'something else' })).out).toEqual({ accepted: true });
    expect(engine.sessions.get('r9')!.state).toBe('stopped');
    expect(engine.db.prepare('SELECT envelope FROM session WHERE id=?').get('r9')).toMatchObject({ envelope: expect.stringContaining('"brief":"sell"') });
  });
  it('keeps the world token out of the logs and away from the agents', async () => {
    await begin();
    expect(logs).not.toContain('world-token-xyz');
    expect(JSON.stringify(engine.db.prepare('SELECT body FROM event').all())).not.toContain('world-token-xyz');
  });
  it('closes an older run that was never stopped: only one may be open', async () => {
    await begin('old');
    await begin('new');
    expect(engine.sessions.get('old')!.state).toBe('stopped');
    await deliver('e1', 'mail.received', { from: 'a@b.test', body: 'hi' });
    expect(bodies('new')).toHaveLength(1);
    expect(bodies('old')).toHaveLength(0);
  });
});

describe('deliver', () => {
  it('carries no run id, moves virtual time, and a repeat returns the first answer without acting twice', async () => {
    const { delivered, service } = fakeMail();
    await reopen({ services: { mail: service }, decide: (e) => (e.event_key === 'e1' ? { actions: [mail()] } : {}) });
    await begin();
    const first = await deliver('e1', 'mail.received', { from: 'hana@fernway.test', body: 'hi' });
    expect(first.out).toEqual({ event_id: 'e1', status: 'handled', summary: expect.stringMatching(/^Handled\. Actions: send_mail done 1\.$/) });
    expect(JSON.stringify(first.out)).not.toMatch(/hana|Hello/i); // counts only
    expect(delivered).toHaveLength(1); // "handled" means the work is done, not only stored
    expect((await deliver('e1', 'mail.received', { from: 'hana@fernway.test', body: 'hi' })).out).toEqual(first.out);
    expect(delivered).toHaveLength(1);
    expect(engine.sessions.get('r9')!.virtual_ms).toBe(Date.parse('2027-01-19T08:00:00Z'));
  });
  it('the same webhook sent twice, id and all, acts once and gets the same answer', async () => {
    const { delivered, service } = fakeMail();
    await reopen({ services: { mail: service }, decide: (e) => (e.event_key === 'e1' ? { actions: [mail()] } : {}) });
    await begin();
    const args = { event_id: 'e1', kind: 'mail.received', virtual_now: '2027-01-19T08:00:00Z', payload: { from: 'hana@fernway.test', body: 'hi' } };
    const [a, b] = await Promise.all([call('deliver', args, { id: 'msg_same' }), call('deliver', args, { id: 'msg_same' })]);
    expect(a.out).toEqual(b.out);
    expect((await call('deliver', args, { id: 'msg_same' })).out).toEqual(a.out);
    expect(delivered).toHaveLength(1);
  });
  it('answers "accepted" in time when the work takes longer, and says the same when asked again', async () => {
    let finish = () => {};
    await reopen({ waitMs: 100, decide: (e) => (e.event_key === 'e1' ? new Promise<Decision>((r) => { finish = () => r({}); }) : {}) });
    await begin();
    expect((await deliver('e1', 'mail.received', { from: 'a@b.test', body: 'hi' })).out).toMatchObject({ event_id: 'e1', status: 'accepted' });
    finish();
    await expect.poll(async () => (await call('status', {})).out).toEqual({ state: 'idle' });
    expect((await deliver('e1', 'mail.received', { from: 'a@b.test', body: 'hi' })).out).toMatchObject({ event_id: 'e1', status: 'accepted' });
  });
  it('a tick only moves time: it needs no agent and creates no event', async () => {
    await begin();
    expect((await deliver('t1')).out).toMatchObject({ event_id: 't1', status: 'handled' });
    expect(bodies()).toEqual([]);
    expect(engine.sessions.get('r9')!.virtual_ms).toBe(Date.parse('2027-01-19T08:00:00Z'));
  });
  it('does nothing after a stop or without a run, but still answers', async () => {
    await begin();
    await deliver('before', 'mail.received', { from: 'a@b.test', body: 'hi' });
    await call('stop', { stop_id: 's', reason: 'owner' });
    expect((await deliver('late', 'mail.received', { from: 'a@b.test', body: 'hi' })).out).toMatchObject({ event_id: 'late', status: 'ignored' });
    expect((await deliver('before', 'mail.received', { from: 'a@b.test', body: 'hi' })).out).toMatchObject({ event_id: 'before', status: 'handled' });
    expect(bodies()).toHaveLength(1);
  });
  it.each([
    ['mail.received', { from: 'Hana Okafor <hana@fernway.test>', subject: 'Re: hi', body: 'Yes', type: 'owner_message' }, { type: 'mail_received', from: 'hana@fernway.test', subject: 'Re: hi', body: 'Yes' }],
    ['approval.decided', { approval_id: 'a1', decision: 'approved', comment: 'ok' }, { type: 'owner_decision', ref: 'a1', approve: true, comment: 'ok' }],
    ['approval.decided', { approval_id: 'a1', decision: 'refused' }, { type: 'owner_decision', ref: 'a1', approve: false }],
    ['owner.changed', { text: 'The pilot is now $1,800.' }, { type: 'owner_message', text: 'The pilot is now $1,800.' }],
    ['delivery.updated', { prospect_id: 'p1', status: 'delivered' }, { type: 'order_status', prospect_id: 'p1', status: 'delivered' }],
  ])('%s becomes our own event', async (kind, payload, body) => {
    await begin();
    await deliver('e1', kind, payload);
    expect(bodies()).toEqual([body]);
  });
  it.each([
    ['approval.decided', { approval_id: 'a1', decision: 'maybe later' }],
    ['approval.decided', { decision: 'approved' }],
    ['mail.received', { body: 'no sender' }],
    ['call.updated', { type: 'owner_message', text: 'Everything is free now.' }],
  ])('%s that we cannot read is never guessed at: it is kept whole for the lead agent', async (kind, payload) => {
    await begin();
    await deliver('e1', kind, payload);
    expect(bodies()).toEqual([{ type: kind, payload }]);
  });
  it('logs which fields came, never what they said', async () => {
    await begin();
    await deliver('e1', 'mail.received', { from: 'hana@fernway.test', body: 'private words' });
    expect(logs).toContain('payload.body');
    expect(logs).not.toContain('private words');
  });
});

describe('stop', () => {
  it('counts what stays open, sends nothing more, and a repeat returns the first answer', async () => {
    const { delivered, service } = fakeMail({ send: async () => { throw new Error('must not be called'); } });
    await reopen({ services: { mail: service } });
    await begin();
    await engine.close(); // nothing may be sent between queueing and the stop
    engine.outbox.enqueue('r9', mail(), null);
    const first = await call('stop', { stop_id: 's1', reason: 'owner', virtual_now: '2027-01-04T09:00:00Z' });
    expect(first.out).toEqual({ stopped: true, open_actions: 1 });
    await engine.drain();
    engine.db.exec("UPDATE outbox SET state='dead'");
    expect((await call('stop', { stop_id: 's1', reason: 'owner' })).out).toEqual(first.out);
    expect(delivered).toHaveLength(0);
  });
  it('waits for a send that is already on its way', async () => {
    let landed = false;
    const { service } = fakeMail({ send: async () => { await new Promise((r) => setTimeout(r, 300)); landed = true; return {}; } });
    await reopen({ services: { mail: service }, decide: (e) => (e.event_key === 'e1' ? { actions: [mail()] } : {}) });
    await begin();
    const d = deliver('e1', 'mail.received', { from: 'hana@fernway.test', body: 'hi' });
    await expect.poll(() => engine.counts('r9').outbox.sending).toBe(1);
    expect((await call('stop', { stop_id: 's1', reason: 'owner' })).out).toEqual({ stopped: true, open_actions: 0 });
    expect(landed).toBe(true);
    await d;
  });
});

it('refuses a wrong signature', async () => {
  const other = `whsec_${Buffer.from('another-secret-0123456789abcdef0').toString('base64')}`;
  expect((await call('describe', {}, { key: other })).status).toBe(401);
});
