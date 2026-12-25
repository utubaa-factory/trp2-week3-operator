import { expect, it } from 'vitest';
import { world, type Call } from './world.ts';

const sells = (pilot: Call[], product = 'delivery-harness') => world((agent) =>
  agent === 'research' ? [['update_prospect', { stage: 'qualified', product_id: product }]]
    : agent === 'conversation' ? [['update_prospect', { stage: 'pilot_agreed' }]]
      : agent === 'pilot' ? pilot : [['no_action', { why: '-' }]]);
const orders = (w: ReturnType<typeof world>) => w.requests().filter((r) => r.action.kind === 'place_order');

it.each([
  ['only saves the stage again', [['update_prospect', { stage: 'pilot_agreed' }]]],
  ['does nothing', [['no_action', { why: 'done' }]]],
] as [string, Call[]][])('asks the owner for the order even when the pilot agent %s', async (_what, pilot) => {
  const w = sells(pilot);
  await w.prospect();
  await w.writes('Yes, please start the pilot. Begin with the route fixes.');
  expect(orders(w)).toHaveLength(1);
  expect(orders(w)[0]!.action.payload!.request).toContain('Begin with the route fixes');
  expect(w.orders()).toHaveLength(0);
  await w.owner(orders(w)[0]!.ref, true);
  expect(w.orders()).toHaveLength(1);
});
it('keeps the words of an agent that orders itself', async () => {
  const a = sells([['place_order', { product_id: 'delivery-harness', request: 'Its own words.' }]]);
  await a.prospect(); await a.writes('Yes, please start the pilot.');
  expect(orders(a).map((r) => r.action.payload!.request)).toEqual(['Its own words.']);
});
it('asks for the order also when the agent only asks the owner whether it may order (second real-model week, team-01)', async () => {
  const w = sells([['ask_owner', { question: 'May I place the order?' }]]);
  await w.prospect(); await w.writes('Good. We agree to start the pilot.');
  expect(orders(w)).toHaveLength(1);
  await w.owner(orders(w)[0]!.ref, true);
  expect(w.orders()).toHaveLength(1);
});
it('the owner reads the price, not its placeholder', async () => {
  const w = sells([['ask_owner', { question: 'She approved $2,000 (the pilot is {{price:pilot}}). Shall I confirm?' }]]);
  await w.prospect(); await w.writes('Good. We agree to start the pilot.');
  const asked = w.sent.filter((a) => a.kind === 'ask_owner').map((a) => String(a.payload!.question)).join();
  expect(asked).toContain('$1,500');
  expect(asked).not.toContain('{{');
});
