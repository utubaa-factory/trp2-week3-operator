import { describe, expect, it } from 'vitest';
import { S } from './helpers.ts';
import { nothing, world, type Call } from './world.ts';

const says = (body: string, ...more: Call[]) => world((agent) => (agent === 'conversation' ? [['send_mail', { subject: 'Pilot', body, claims: [] }], ...more] : nothing));
const promised = (w: ReturnType<typeof world>) => w.engine.crm.memory(S, 'hana').filter((m) => m.kind === 'commitment').map((m) => m.body);
const after = async (w: ReturnType<typeof world>) => { await w.prospect(); await w.writes('Thanks, tell me more.'); return w; };

describe('from the second real-model week, step 91: a promise the agent did not record', () => {
  it('is saved by code once the mail has gone out, and shown to every agent that works on this person', async () => {
    const w = await after(says('Good to hear. I will send over the access details by tomorrow morning. Which team is this for?'));
    expect(promised(w)).toEqual(['I will send over the access details by tomorrow morning.']);
    await w.writes('Hello again.');
    expect(w.contexts.at(-1)).toContain('We promised: I will send over the access details by tomorrow morning.');
  });
  it.each(['I’ll be in touch shortly with next steps.', "We'll share the plan on Friday.", 'You will have the results by Friday.', 'I will reach out as soon as I have an update.'])('counts: %s', async (body) => {
    expect(promised(await after(says(body)))).toHaveLength(1);
  });
  it.each(['Will you be there on Friday?', 'I will not write again.', "We won't share your details.", 'We will need your backlog first.', 'A gate checks each version before it takes traffic.'])('does not count: %s', async (body) => {
    expect(promised(await after(says(body)))).toEqual([]);
  });
  it('is not saved twice when the agent recorded it itself', async () => {
    expect(promised(await after(says('I will send the plan on Friday.', ['record_commitment', { promise: 'Send the plan', due: 'Friday' }])))).toEqual(['Send the plan']);
  });
  it('is not a promise while the mail has not gone out, and becomes one when it does', async () => {
    const w = says('I will send the plan on Friday.');
    await w.prospect();
    w.net.mailDown = true;
    await w.writes('Thanks, tell me more.');
    expect(promised(w)).toEqual([]);
    w.net.mailDown = false;
    await w.drain();
    expect(promised(w)).toHaveLength(1);
  });
  it('a mail the owner declines promises nothing', async () => {
    const w = await after(says('I will send you the plan with 20% off on Friday.'));
    expect(w.requests()).toHaveLength(1);
    await w.owner(w.requests()[0]!.ref, false);
    expect(promised(w)).toEqual([]);
  });
});
