import { describe, expect, it } from 'vitest';
import { S } from './helpers.ts';
import { nothing, world, type Call } from './world.ts';

async function talk(...answers: Call[][]) {
  const w = world((agent) => (agent === 'conversation' ? [...(answers.shift() ?? []), ...nothing] : nothing));
  await w.prospect();
  const facts = () => w.engine.crm.memory(S, 'hana');
  return { ...w, facts };
}
const fact = (t: string): Call[] => [['update_prospect', { facts: [t] }]];

describe('memory', () => {
  it('replaces a fact, and keeps which entry replaced it, its source and time', async () => {
    const w = await talk(fact('Budget is $2,000'), [['update_memory', { replace: [{ id: 1, text: 'Budget is $3,000' }] }]]);
    await w.writes('We have $2,000');
    await w.writes('Make that $3,000');
    expect(w.facts().map((m) => m.body)).toEqual(['Budget is $3,000']);
    expect(w.engine.db.prepare('SELECT state, replaced_by, source, at_ms FROM memory WHERE seq=1').get()).toEqual({ state: 'replaced', replaced_by: 2, source: 'mail_received', at_ms: 2 });
    await w.writes('hello');
    const memory = w.contexts.at(-1)!.split('# thread')[0]!;
    expect(memory).toContain('$3,000');
    expect(memory).not.toContain('Budget is $2,000');
  });
  it('forgets the words themselves', async () => {
    const w = await talk(fact('Her son is ill'), [['update_memory', { forget: [1] }]]);
    await w.writes('My son is ill');
    await w.writes('Please forget that');
    expect(w.facts()).toEqual([]);
    expect(JSON.stringify(w.engine.db.prepare('SELECT * FROM memory').all())).not.toContain('son');
    expect(w.engine.db.prepare('SELECT state FROM memory WHERE seq=1').get()).toEqual({ state: 'forgotten' });
  });
  it('closes a promise that was kept, and only shows open ones', async () => {
    const w = await talk([['record_commitment', { promise: 'Send the plan' }]], [['update_memory', { done: [1] }]]);
    await w.writes('Send me a plan');
    await w.writes('Got it, thanks');
    await w.writes('hello');
    expect(w.contexts.at(-1)).not.toContain('We promised: Send the plan');
    expect(w.engine.db.prepare('SELECT state FROM memory WHERE seq=1').get()).toEqual({ state: 'done' });
  });
  it("cannot touch another person's memory, or forget a promise we made", async () => {
    const w = await talk([['record_commitment', { promise: 'Send the plan' }]], [['update_memory', { forget: [1] }]], [['update_memory', { done: [99] }]]);
    await w.writes('a');
    await w.writes('b');
    await w.writes('c');
    expect(w.facts().map((m) => m.body)).toEqual(['Send the plan']);
  });
  it('can learn a forgotten or replaced fact again', async () => {
    const w = await talk(fact('Uses Go'), [['update_memory', { replace: [{ id: 1, text: 'Uses Rust' }] }]], [['update_memory', { replace: [{ id: 2, text: 'Uses Go' }] }]]);
    for (const x of ['a', 'b', 'c']) await w.writes(x);
    expect(w.facts().map((m) => m.body)).toEqual(['Uses Go']);
  });
});
