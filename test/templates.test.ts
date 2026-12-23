import { describe, expect, it } from 'vitest';
import { S } from './helpers.ts';
import { nothing, world, type Call } from './world.ts';

const HELLO = 'Hello {{name}}, how big is the backlog at {{company}}?';
const propose = (body = HELLO): Call => ['propose_template', { subject: 'Your backlog', body, product_id: 'delivery-harness', claims: [] }];
const qualify: Call[] = [['update_prospect', { stage: 'qualified', product_id: 'delivery-harness' }]];
/** Outreach uses the template it is shown, and proposes one when there is none. */
function outreach(proposal: () => Call = propose) {
  const w: ReturnType<typeof world> = world((agent) => {
    if (agent === 'research') return qualify;
    if (agent !== 'outreach') return nothing;
    const id = /^(first-[0-9a-f]{8}) \((?:approved|waiting)/m.exec(w.contexts.at(-1)!)?.[1];
    return [id ? ['use_template', { template_id: id }] : proposal()];
  });
  const mei = () => w.event({ type: 'prospect_added', prospect: { id: 'mei', name: 'Mei', email: 'mei@tallow.test', company: 'Tallow' } });
  return { ...w, mei };
}

describe('a new message template', () => {
  it('waits for the owner once, then goes to everyone it was meant for', async () => {
    const w = outreach();
    await w.prospect();
    await w.mei();
    expect(w.mails()).toEqual([]);
    expect(w.requests()).toHaveLength(1);
    expect(w.requests()[0]!.action).toMatchObject({ kind: 'approve_template', payload: { body: HELLO } });
    await w.owner(w.requests()[0]!.ref, true);
    expect(w.mails().sort()).toEqual(['Hello Hana, how big is the backlog at Fernway?', 'Hello Mei, how big is the backlog at Tallow?']);
  });
  it('is reused without asking again', async () => {
    const w = outreach();
    await w.prospect();
    await w.owner(w.requests()[0]!.ref, true);
    await w.mei();
    expect(w.mails()).toHaveLength(2);
    expect(w.requests()).toHaveLength(1);
  });
  it('is never sent after a no; new wording is asked about again', async () => {
    let body = HELLO;
    const w = outreach(() => propose(body));
    await w.prospect();
    body = 'Hi {{name}}, is there work waiting?';
    await w.owner(w.requests()[0]!.ref, false);
    expect(w.mails()).toEqual([]);
    expect(w.requests()).toHaveLength(2);
    await w.owner(w.requests()[1]!.ref, true);
    expect(w.mails()).toEqual(['Hi Hana, is there work waiting?']);
  });
  it('covers only the approved words: changed wording waits again', async () => {
    const w = outreach();
    await w.prospect();
    await w.owner(w.requests()[0]!.ref, true);
    await w.mei();
    const sent = JSON.parse(w.engine.outbox.get(w.engine.db.prepare("SELECT MAX(seq) s FROM outbox WHERE kind='send_mail'").get()!.s as number)!.action);
    const tier = (a: object) => w.engine.outbox.preview(S, { ...sent, step: 'again', ...a }).tier;
    expect(tier({})).toBe('act');
    expect(tier({ draft: 'Buy now', payload: { ...sent.payload, body: 'Buy now' } })).toBe('wait_for_owner');
    expect(tier({ payload: { ...sent.payload, subject: 'Urgent' } })).toBe('wait_for_owner');
  });
  it('cannot be avoided by writing freely to someone who has not written to us', async () => {
    const free: Call[] = [['send_mail', { subject: 'Hi', body: 'Hello there', claims: [] }]];
    const w = world((agent) => (agent === 'research' ? qualify : free));
    await w.prospect();
    w.engine.events.put(S, 'task-1', { type: 'task', prospect_id: 'hana', task: 'write' }, null, { origin: 'internal' });
    await w.drain();
    expect(w.mails()).toEqual([]);
    expect(w.requests().map((r) => r.action.kind)).toEqual(['send_mail']);
  });
  it('is not needed for an answer to someone who wrote to us', async () => {
    const w = world((agent) => (agent === 'conversation' ? [['send_mail', { subject: 'Re', body: 'Thanks, how many changes wait?', claims: [] }]] : nothing));
    await w.prospect();
    await w.writes('Tell me more');
    expect(w.mails()).toHaveLength(1);
  });
  it('states the price in force when it is sent, not when it was approved', async () => {
    const w = outreach(() => propose('Hello {{name}}, the pilot is {{price:pilot}}. Interested?'));
    await w.prospect();
    await w.owner(w.requests()[0]!.ref, true);
    const p = w.engine.registry.one(S, 'products', 'delivery-harness', 0);
    w.engine.registry.put(S, 'products', p.id, { ...p, prices: p.prices.map((x) => (x.id === 'pilot' ? { ...x, amount: 1800 } : x)) }, 0, 'owner');
    await w.mei();
    expect(w.mails().at(-1)).toContain('$1,800');
  });
});
