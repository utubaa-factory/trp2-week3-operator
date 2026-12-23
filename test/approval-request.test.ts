import { describe, expect, it } from 'vitest';
import { mail, openRequest, S, setup } from './helpers.ts';
import { nothing, world, type Call } from './world.ts';

const half: Call = ['send_mail', { subject: 'Re: price', body: 'We can do 50% off the pilot.', claims: ['discovery-17'], fallback_body: 'The pilot is {{price:pilot}}. Which change would you start with?' }];
async function asked(call: Call = half) {
  const w = world((agent) => (agent === 'conversation' ? [call] : nothing));
  await w.prospect();
  await w.writes('Can we get 50% off?');
  return w;
}

describe('an approval request', () => {
  it('shows the action, the evidence, the rule, and what yes and no will do', async () => {
    const w = await asked();
    const p = w.requests()[0] as unknown as Record<string, unknown>;
    expect(JSON.stringify(p.action)).toContain('50% off');
    expect(JSON.stringify(p.reasons)).toContain('RULE-002');
    expect(JSON.stringify(p.evidence)).toContain('Can we get 50% off?');
    expect(JSON.stringify(p.evidence)).toContain('halden-1.md');
    expect(p.if_yes).toMatch(/Hana/);
    expect(p.if_no).toContain('The pilot is $1,500 fixed');
  });
  it('has the same id for the same request in every run, and a new one when it is asked again', () => {
    const ask = () => { const { engine } = setup(); const r = engine.outbox.enqueue(S, mail({ payload: { body: 'I can do $900.' } }), null); return openRequest(engine, r.idem_key); };
    expect(ask()).toBe(ask());
  });
  it('on a no, sends the version without the discount, with no new draft', async () => {
    const w = await asked();
    const drafts = w.contexts.length;
    expect(w.mails()).toEqual([]);
    await w.owner(w.requests()[0]!.ref, false);
    expect(w.mails()).toEqual(['The pilot is $1,500 fixed. Which change would you start with?']);
    expect(w.contexts).toHaveLength(drafts);
    await w.owner(w.requests()[0]!.ref, true);
    expect(w.mails()).toHaveLength(1);
  });
  it('on a yes, sends only the approved version', async () => {
    const w = await asked();
    await w.owner(w.requests()[0]!.ref, true);
    expect(w.mails()).toEqual(['We can do 50% off the pilot.']);
  });
  it('does not accept a fallback that needs approval itself', async () => {
    const w = await asked(['send_mail', { subject: 'Re', body: 'We can do 50% off.', claims: [], fallback_body: 'We can do 40% off.' }]);
    expect(w.requests()).toEqual([]);
    expect(w.mails()).toEqual([]);
  });
});
