import { describe, expect, it } from 'vitest';
import { S, seed } from './helpers.ts';
import { world, type Call } from './world.ts';

const DAY = 86_400_000;
/** Every agent wants to write, whatever the trigger: only the rule can hold them back. */
async function eager(first = 'What does it cost?') {
  let n = 0;
  const w = world((agent): Call[] => (agent === 'conversation' ? [['send_mail', { subject: 'Hello', body: `Note number ${++n} for you.`, product_id: 'delivery-harness' }]] : [['no_action', { why: 'x' }]]));
  const at = async (day: number, body: Record<string, unknown>) => { w.engine.events.ingest(S, `d${day}`, body, day * DAY); await w.drain(); };
  const says = (day: number, body: string) => at(day, { type: 'mail_received', from: 'hana@fernway.test', body });
  /** The way round a limit on timers: the lead hands the same person to another agent. */
  const task = async (day: number) => { w.engine.events.ingest(S, `t${day}`, { type: 'tock' }, day * DAY); await w.drain(); w.engine.events.put(S, `task/${day}`, { type: 'task', prospect_id: 'hana', task: 'The goal is at risk. Write to Hana again.' }, null, { origin: 'internal' }); await w.drain(); };
  const refused = () => (w.engine.db.prepare("SELECT tool_results r FROM step WHERE agent='conversation' ORDER BY seq DESC LIMIT 1").get() as { r: string }).r;
  await w.prospect();
  await says(1, first);
  return { ...w, says, task, refused };
}

describe('at most two follow-ups to one person in seven days', () => {
  it('stops the third, also when another agent asks for it', async () => {
    const w = await eager();
    expect(w.mails()).toHaveLength(1); // an answer, not a follow-up
    for (const day of [2, 3, 4]) await w.task(day);
    expect(w.mails()).toHaveLength(3);
    expect(w.refused()).toContain('RULE-015'); // the agent is told why
  });
  it('allows the next one once a week has passed', async () => {
    const w = await eager();
    for (const day of [2, 3, 8.5]) await w.task(day);
    expect(w.mails()).toHaveLength(3);
    await w.task(9.5); // day 2 is more than a week ago, day 3 is not
    expect(w.mails()).toHaveLength(4);
  });
  it('always lets us answer someone who writes back', async () => {
    const w = await eager();
    for (const day of [2, 3]) await w.task(day);
    await w.says(4, 'Sorry, I was away. Tell me more?');
    expect(w.mails()).toHaveLength(4);
    await w.task(5);
    expect(w.mails()).toHaveLength(4); // an answer does not give two new follow-ups
  });
  it('does not hold back news to a customer who agreed to a pilot', async () => {
    const w = await eager();
    w.engine.record({ session_id: S, seq: 1, virtual_ms: 0 } as never, [{ t: 'stage', subject: 'hana', stage: 'pilot_agreed' }]);
    expect(w.stage()).toBe('pilot_agreed');
    for (const day of [2, 3, 4]) await w.task(day);
    expect(w.mails()).toHaveLength(4);
  });
  it('is locked, so no agent and no message can change it during a run', () => {
    expect(seed.find((s) => s.id === 'RULE-015')?.body).toMatchObject({ tier: 'never', locked: true });
  });
});
