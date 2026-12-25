import { expect, it } from 'vitest';
import { memoryOf, traceOf } from '../src/trace.ts';
import { runMarket, SESSION } from '../sim/market.ts';
import { goodModel } from '../sim/models.ts';
import { inventedTeams } from '../sim/personas.ts';
import { seed } from './helpers.ts';

it('a trace names the trigger, agent, context, model, cost, action and reason of every step, and memory is saved each week', async () => {
  const weeks: Record<string, unknown>[] = [];
  const r = await runMarket({ model: goodModel, people: inventedTeams(3), seed, days: 14, onWeek: (engine, now) => void weeks.push(memoryOf(engine.db, SESSION, now)) });
  const lines = traceOf(r.engine.db, SESSION) as { trigger: { type: string }; agent: string | null; turns: { model: string; list_price_usd: number; context: unknown[]; tried: unknown[] }[]; actions: { kind: string; gate: string; reason: string[]; ended: string }[] }[];
  expect(lines.length).toBe((r.engine.db.prepare('SELECT COUNT(*) n FROM event').get() as { n: number }).n);
  expect(lines.reduce((n, l) => n + l.actions.filter((a) => a.kind === 'send_mail' && a.ended === 'done').length, 0)).toBe(r.mails.length);
  for (const l of lines.filter((x) => x.agent)) {
    expect(l.trigger.type).toBeTruthy();
    for (const t of l.turns) { expect(t.model).toBe('scripted'); expect(t.context.length).toBeGreaterThan(0); expect(t.tried.length).toBeGreaterThan(0); expect(t.list_price_usd).toBe(0); }
    for (const a of l.actions) expect(a.reason.length).toBeGreaterThan(0);
  }
  expect(weeks.map((w) => w.day)).toEqual([7, 14]);
  expect(weeks[1]).toMatchObject({ opted_out: ['team-02', 'team-03'] });
  expect(JSON.stringify(weeks[1])).toContain('1800'); // the owner's price from day 10
  expect(JSON.stringify([lines, weeks])).not.toMatch(/operator_token|whsec_/);
});
