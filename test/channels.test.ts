import { expect, it } from 'vitest';
import { team } from '../src/agents/team.ts';
import type { ActionInput } from '../src/policy/gate.ts';
import { ownerDecides, openRequest, S, seed, setup } from './helpers.ts';
import type { Seed } from '../src/registry/registry.ts';

const order = (product: string): ActionInput => ({ kind: 'place_order', subject: 'hana', step: `order/${product}`, product_id: product, payload: { request: 'Rank our backlog.' } });
function shop(entries: Seed = seed) {
  const went: Record<string, string[]> = { delivery: [], handoff: [] };
  const to = (name: string) => ({ idempotent: true, send: async ({ action }: { action: ActionInput }) => { went[name]!.push(action.product_id!); return {}; } });
  const { engine } = setup({ seed: entries, handler: team({ generate: async () => { throw new Error('no model needed'); } }), services: { delivery: to('delivery'), handoff: to('handoff'), approvals: { idempotent: true, send: async () => ({}) }, pipeline: { idempotent: true, send: async () => ({}) } } });
  engine.db.prepare("INSERT INTO prospect (session_id,id,name,email,stage) VALUES (?,'hana','Hana','hana@fernway.test','pilot_agreed')").run(S);
  const buy = async (product: string) => {
    const row = engine.outbox.enqueue(S, order(product), null);
    if (row.state === 'held') ownerDecides(engine, openRequest(engine, row.idem_key), true);
    await engine.drain();
    return row;
  };
  return { engine, went, buy };
}

it('an approved order goes where its product says it is delivered', async () => {
  const a = shop(); await a.buy('delivery-harness');
  expect(a.went).toEqual({ delivery: ['delivery-harness'], handoff: [] });
  const b = shop(); await b.buy('backlog-audit');
  expect(b.went).toEqual({ delivery: [], handoff: ['backlog-audit'] });
});
it('a product whose channel nobody serves cannot be ordered', async () => {
  const odd = seed.map((e) => (e.id === 'backlog-audit' ? { ...e, body: { ...(e.body as object), delivery_channel: 'carrier-pigeon' } } : e)) as Seed;
  const row = await shop(odd).buy('backlog-audit');
  expect(row).toMatchObject({ state: 'blocked', tier: 'never' });
  expect(row.reasons).toContain('carrier-pigeon');
});
