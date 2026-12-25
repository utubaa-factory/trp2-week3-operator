import { expect, it } from 'vitest';
import { S, setup } from './helpers.ts';

const DAY = 86_400_000;
function book() {
  const { engine } = setup();
  const add = (id: string) => engine.db.prepare("INSERT INTO prospect (session_id,id,name,email,stage) VALUES (?,?,?,?,'new')").run(S, id, id, `${id}@x.test`);
  const move = (id: string, day: number, ...stages: string[]) => { for (const s of stages) engine.crm.setStage(S, id, s, day * DAY); };
  return { engine, add, move };
}

it('forecasts a call when a prospect enters a stage, and scores it when the call happens, fails or is overdue', () => {
  const { engine, add, move } = book();
  for (const id of ['a', 'b', 'c']) { add(id); move(id, 0, 'qualified', 'contacted'); }
  expect(engine.crm.forecasts(S, 0)).toMatchObject({ scored: 0, brier: null });
  move('a', 2, 'replied', 'call_booked');
  move('b', 3, 'opted_out');
  const f = engine.crm.forecasts(S, 40 * DAY); // c never did anything
  expect(f.open).toBe(0);
  expect(f.list.filter((x) => x.subject === 'a').every((x) => x.outcome === 1)).toBe(true);
  expect(f.list.filter((x) => x.subject !== 'a').every((x) => x.outcome === 0)).toBe(true);
  expect(f.brier).toBeCloseTo(f.list.reduce((n, x) => n + (x.p - x.outcome!) ** 2, 0) / f.list.length, 10);
});
it('learns: later forecasts move towards what really happened', () => {
  const { engine, add, move } = book();
  add('first'); move('first', 0, 'qualified', 'contacted');
  for (let i = 0; i < 20; i++) { add(`n${i}`); move(`n${i}`, 0, 'qualified', 'contacted'); move(`n${i}`, 1, 'opted_out'); }
  add('last'); move('last', 2, 'qualified', 'contacted');
  const p = (id: string) => engine.crm.forecasts(S, 2 * DAY).list.find((x) => x.subject === id && x.stage === 'contacted')!.p;
  expect(p('last')).toBeLessThan(p('first') / 2);
});
it('a forecast never changes after it was made', () => {
  const { engine, add, move } = book();
  add('a'); move('a', 0, 'qualified');
  const before = engine.crm.forecasts(S, 0).list[0]!.p;
  move('a', 1, 'lost');
  expect(engine.crm.forecasts(S, DAY).list[0]!.p).toBe(before);
});
