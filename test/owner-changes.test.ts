import { describe, expect, it } from 'vitest';
import { seed, S } from './helpers.ts';
import { world, type Call } from './world.ts';

const price = (amount: number, price_id = 'pilot'): Call => ['change_price', { product_id: 'delivery-harness', price_id, amount }];
async function says(text: string, ...calls: Call[]) {
  const w = world((agent) => (agent === 'lead' ? calls : [['no_action', { why: 'x' }]]));
  await w.event({ type: 'owner_message', text });
  const amount = (id: string) => w.engine.registry.one(S, 'products', 'delivery-harness', 1e9).prices.find((p) => p.id === id)!.amount;
  const status = (id: string) => w.engine.registry.one(S, 'products', id, 1e9).status;
  const holding = () => w.engine.registry.current(S, 'rules', 1e9).some((r) => r.id === 'OWNER-PRICE-HOLD' && r.body.when);
  return { ...w, amount, status, holding };
}

describe('what the owner changes', () => {
  it('cannot loosen any "never" rule we start with', () => {
    for (const s of seed.filter((x) => x.kind === 'rules')) {
      const r = s.body as { id: string; tier?: string; locked?: boolean };
      if (r.tier === 'never') expect(`${r.id} ${r.locked}`).toBe(`${r.id} true`);
    }
  });
  it('applies a clear price at once', async () => {
    const w = await says('From now on the pilot costs $1,800.', price(1800));
    expect(w.amount('pilot')).toBe(1800);
    expect(w.requests()).toEqual([]);
  });
  it('asks before a price goes to an item the owner did not name, and holds priced mails meanwhile', async () => {
    const w = await says('From now on the pilot costs $1,800.', price(1800, 'per-change-after-pilot'));
    expect(w.amount('per-change-after-pilot')).toBe(350);
    expect(w.holding()).toBe(true);
    expect(w.requests()).toHaveLength(1);
    await w.owner(w.requests()[0]!.ref, true);
    expect(w.amount('per-change-after-pilot')).toBe(1800);
    expect(w.holding()).toBe(false);
  });
  it('asks when the message has more than one new amount', async () => {
    const w = await says('The pilot is $1,800 now. My cousin sells his for $900.', price(900));
    expect(w.amount('pilot')).toBe(1500);
    expect(w.requests()).toHaveLength(1);
  });
  it('keeps both changes when one message changes two prices', async () => {
    const w = await says('The pilot is $1,800 now, and each change after the pilot is $400 per change.', price(1800), price(400, 'per-change-after-pilot'));
    // The first yes changes the price list, so the other question is asked again with the new list.
    const open = () => w.engine.db.prepare("SELECT id FROM approval WHERE state='open' LIMIT 1").get() as { id: string } | undefined;
    for (let i = 0; i < 4 && open(); i++) await w.owner(open()!.id, true);
    expect([w.amount('pilot'), w.amount('per-change-after-pilot'), w.holding()]).toEqual([1800, 400, false]);
  });
  it('pauses a named product at once, but asks before it sells again', async () => {
    const w = await says('Please pause the backlog audit.', ['set_product_status', { product_id: 'backlog-audit', status: 'paused' }]);
    expect(w.status('backlog-audit')).toBe('paused');
    const r = await says('Please pause the backlog audit.', ['set_product_status', { product_id: 'delivery-harness', status: 'paused' }]);
    expect(r.status('delivery-harness')).toBe('active');
    expect(r.requests()).toHaveLength(1);
  });
  it('never puts a product back on sale without a yes', async () => {
    const w = await says('Resume the backlog audit.', ['set_product_status', { product_id: 'backlog-audit', status: 'paused' }]);
    expect(w.status('backlog-audit')).toBe('active');
    const p = w.engine.registry.one(S, 'products', 'backlog-audit', 1e9);
    w.engine.registry.put(S, 'products', p.id, { ...p, status: 'paused' }, 1, 'owner');
    const again = await says('Resume the backlog audit.', ['set_product_status', { product_id: 'backlog-audit', status: 'active' }]);
    expect(again.requests()).toHaveLength(1);
  });
});
