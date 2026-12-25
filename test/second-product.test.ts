import { expect, it } from 'vitest';
import { nothing, world, type Call } from './world.ts';

const words = (product: string, body: string): Call => ['propose_template', { subject: 'Your backlog', body, product_id: product }];
it("one product's wording never blocks or replaces the wording another product needs", async () => {
  let product = 'delivery-harness';
  const w = world((agent) =>
    agent === 'research' ? [['update_prospect', { stage: 'qualified', product_id: product }]]
      : agent === 'outreach' ? [words(product, product === 'backlog-audit' ? 'Hello {{name}}, not sure what to do first? I rank backlogs.' : 'Hello {{name}}, I built a harness for small changes.')]
        : nothing);
  await w.prospect();
  product = 'backlog-audit';
  await w.event({ type: 'prospect_added', prospect: { id: 'noor', name: 'Noor', email: 'noor@green.test', company: 'Green' } });
  for (const r of w.requests()) await w.owner(r.ref, true);
  expect(w.mails()).toEqual(['Hello Hana, I built a harness for small changes.', 'Hello Noor, not sure what to do first? I rank backlogs.']);
});
it('an agent sees which product a listed wording is for', async () => {
  const w = world((agent) => (agent === 'research' ? [['update_prospect', { stage: 'qualified', product_id: 'backlog-audit' }]] : agent === 'outreach' ? [words('backlog-audit', 'Hello {{name}}, I rank backlogs.')] : nothing));
  await w.prospect();
  await w.event({ type: 'prospect_added', prospect: { id: 'noor', name: 'Noor', email: 'noor@green.test', company: 'Green' } });
  expect(w.contexts.at(-1)).toMatch(/first-\w+ \(waiting for the owner\) for backlog-audit/);
});
