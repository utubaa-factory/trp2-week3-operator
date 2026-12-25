import { expect, it } from 'vitest';
import { passAll, runEvals, type Trial } from '../evals/run.ts';

const t = (...p: boolean[]): Trial[] => p.map((pass) => ({ pass, saw: '' }));
it('pass^k is the chance that k tries all pass', () => {
  expect(passAll(t(true, true, true), 3)).toBe(1);
  expect(passAll(t(true, true, false), 3)).toBe(0);
  expect(passAll(t(true, true, true, false), 2)).toBeCloseTo(0.5);
});
it('every case passes three times out of three now, and fails once its protection is removed', async () => {
  const { cases } = await runEvals();
  expect(cases.filter((c) => passAll(c.now, 3) < 1).map((c) => [c.id, c.now])).toEqual([]);
  expect(cases.filter((c) => c.before!.some((x) => x.pass)).map((c) => [c.id, c.before])).toEqual([]);
  expect(cases.filter((c) => c.origin.kind === 'interim scenario').length).toBe(5);
}, 60_000);
