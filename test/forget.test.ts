import { expect, it } from 'vitest';
import { S } from './helpers.ts';
import { nothing, world, type Call } from './world.ts';

it('a forgotten fact is gone from the mail it came from and from its older versions, so no agent sees it again', async () => {
  const answers: Call[][] = [
    [['update_prospect', { facts: ['Her son is ill'] }]],
    [['update_memory', { replace: [{ id: 1, text: 'Her son is in hospital' }] }]],
    [['update_memory', { forget: [2] }]],
  ];
  const w = world((agent) => (agent === 'conversation' ? [...(answers.shift() ?? []), ...nothing] : nothing));
  await w.prospect();
  await w.writes('My son is ill, so I am slow.');
  await w.writes('My son is in hospital now.');
  await w.writes('We have 120 tickets. Please forget what I said about my family.');
  await w.writes('Hello?');
  expect(w.contexts.at(-1)).not.toMatch(/\bson\b/);
  expect(w.contexts.at(-1)).toContain('120 tickets');
  expect(JSON.stringify(w.engine.db.prepare('SELECT * FROM memory').all())).not.toMatch(/\bson\b/);
  expect(w.engine.crm.repliedSince(S, 'hana', 0)).toBe(true);
});
