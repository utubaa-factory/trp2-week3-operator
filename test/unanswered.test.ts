import { describe, expect, it } from 'vitest';
import { seed } from './helpers.ts';
import { nothing, world, type Call } from './world.ts';
import type { Agent } from '../src/registry/schemas.ts';

const mail = (claims: string[], more: Record<string, unknown> = {}): Call[] => [['send_mail', { subject: 'Pilot', body: 'A gate checks each version before it takes traffic.', product_id: 'delivery-harness', claims, ...more }]];
const asked = (w: ReturnType<typeof world>) => w.sent.filter((a) => a.kind === 'ask_owner').map((a) => String(a.payload!.question));

describe('from the real-model week of 25 December: two buyers asked the price and heard nothing', () => {
  it('a refused claim names the wrong id and the ones that exist', async () => {
    const w = world((agent) => (agent === 'conversation' ? mail(['evidence-gate-before-traffic']) : nothing));
    await w.prospect();
    await w.writes('What does it cost?');
    const said = (w.engine.db.prepare("SELECT tool_results FROM step WHERE agent='conversation' ORDER BY seq LIMIT 1").get() as { tool_results: string }).tool_results;
    expect(said).toContain('\\"evidence-gate-before-traffic\\"');
    expect(said).toMatch(/gate-before-traffic, /);
  });
  it.each([
    ['every reply is refused', mail(['made-up'])],
    ['the agent gives up', nothing],
    ['only a fact and a product were saved', [['update_prospect', { product_id: 'delivery-harness', facts: ['120 tickets'] }], ...mail(['made-up'])] as Call[]],
  ])('asks the owner when %s, so the customer is not forgotten', async (_what, calls) => {
    const w = world((agent, trigger) => (agent !== 'conversation' ? nothing : /owner answered/.test(trigger) ? mail([]) : calls));
    await w.prospect();
    await w.writes('What does the pilot cost and what is included?');
    expect(asked(w).join()).toContain('What does the pilot cost');
  });
  it('does not ask about a mail that needs no answer, or one that was answered', async () => {
    const quiet = world(() => nothing);
    await quiet.prospect(); await quiet.writes('Thanks, that is clear.');
    expect(asked(quiet)).toEqual([]);
    const answered = world((agent) => (agent === 'conversation' ? mail([]) : nothing));
    await answered.prospect(); await answered.writes('What does it cost?');
    expect(asked(answered)).toEqual([]);
  });
});
describe('choosing the product', () => {
  it('research sees who each product is for and what it delivers', async () => {
    const w = world();
    await w.prospect();
    for (const p of seed.filter((e) => e.kind === 'products').map((e) => e.body as { for: string; delivers: string })) { expect(w.contexts[0]).toContain(p.for); expect(w.contexts[0]).toContain(p.delivers); }
  });
  it('research has to decide: it cannot leave a person undecided', () => {
    expect((seed.find((e) => e.kind === 'agents' && e.id === 'research')!.body as Agent).tools).toEqual(['update_prospect']);
  });
  it('a first mail is about the product chosen for that person', async () => {
    const w = world((agent, trigger) =>
      agent === 'research' ? [['update_prospect', { stage: 'qualified', product_id: 'backlog-audit' }]]
        : agent === 'outreach' ? [['propose_template', { subject: 'Hi', body: 'Hello {{name}}, I built a harness.', product_id: /refused/.test(trigger) ? 'backlog-audit' : 'delivery-harness' }]] : nothing);
    await w.prospect();
    expect(w.requests()).toEqual([]);
  });
});
it('a refusal quotes the words that caused it, also when they stand in the subject line (second real-model week, step 49)', async () => {
  const honest = 'We have not shown any compliance certification, including HIPAA.';
  const w = world((agent) => (agent !== 'conversation' ? nothing : [['send_mail', { subject: 'HIPAA certification', body: honest, product_id: 'delivery-harness', claims: [] }]]));
  await w.prospect();
  await w.writes('Is your delivery HIPAA certified?');
  const said = (w.engine.db.prepare("SELECT tool_results FROM step WHERE agent='conversation' ORDER BY seq LIMIT 1").get() as { tool_results: string }).tool_results;
  expect(said).toContain('RULE-007');
  expect(said).toContain('hipaa certification');
});
