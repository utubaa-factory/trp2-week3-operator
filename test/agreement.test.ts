import { describe, expect, it } from 'vitest';
import { nothing, world, type Call } from './world.ts';

/** The model always believes they agreed. Code must check that their own words say so. */
const eager = (ourMail = 'The pilot is {{price:pilot}}.') => {
  let mails = 0;
  const w = world((agent, t): Call[] => {
    if (agent === 'pilot' && /pilot_agreed/.test(t)) return [['place_order', { product_id: 'delivery-harness', request: 'Route planning.' }]];
    if (agent !== 'conversation') return nothing;
    return mails++ === 0 ? [['send_mail', { subject: 'Pilot', body: ourMail }]] : [['update_prospect', { stage: 'pilot_agreed', facts: ['Has 120 small tickets.'] }]];
  });
  return { w, says: async (text: string) => { await w.prospect(); await w.writes('What does it cost?'); await w.writes(text); return w.stage(); } };
};

describe('a pilot counts as agreed only when they say so', () => {
  it.each([
    'That works for us. I can approve up to $2,000 myself. Can we talk on Thursday at 14:00?', // seen with real models on 24 Dec 2026
    'Sounds good, send me the details.',
    'Yes, Thursday works.',
    "Let's start with a call.",
    'What happens after we start the pilot?',
    'We could start the pilot in January if the board agrees.',
    'We are not ready to start the pilot.',
    "I don't agree to the pilot price.",
    'I need approval before we order the pilot.',
    "Interesting. I'd like to discuss how to start the pilot.",
    'Thanks.\n\nOn Monday Ezra wrote:\n> We agree to start the pilot.',
    '> We agree to start the pilot.\nWho wrote this?',
  ])('no: %s', async (text) => expect(await eager().says(text)).toBe('replied'));
  it.each([
    'Good. We agree to start the pilot. Please begin with the route-planning fixes.',
    "We'd like to start the pilot next week.",
    "Let's go ahead with the pilot.",
    'Please place the order.',
    'Please start the pilot in May.',
    'We accept the pilot at $1,500.',
    'Can we talk on Thursday? Either way, go ahead with the pilot.',
    'Count us in for the pilot!',
  ])('yes: %s', async (text) => expect(await eager().says(text)).toBe('pilot_agreed'));
  it.each(['Yes please.', 'Sure, go for it', 'ok', 'Yes, that is fine. Thanks!', 'We agree.'])('a short yes counts when we asked whether to start: %s', async (text) => {
    expect(await eager('The pilot is {{price:pilot}}. Shall I start the pilot?').says(text)).toBe('pilot_agreed');
    expect(await eager('The pilot is {{price:pilot}}. Shall we talk on Thursday?').says(text)).toBe('replied');
  });
  it.each(['That works for us. I can approve up to $2,000 myself. Can we talk on Thursday at 14:00?', 'Sounds good.', 'Sure. Can we have a call first?', 'Ok, send me an invite for a meeting.'])('an unclear yes to that question does not: %s', async (text) => {
    expect(await eager('The pilot is {{price:pilot}}. Shall I start the pilot?').says(text)).toBe('replied');
  });
  it('asks the owner for nothing, orders nothing, and tells the agent what to do instead', async () => {
    const { w, says } = eager();
    await says('That works for us. Can we talk on Thursday?');
    expect(w.requests().filter((r) => r.action.kind === 'place_order')).toEqual([]);
    const said = JSON.stringify(w.engine.db.prepare('SELECT tool_results FROM step').all());
    expect(said).toMatch(/ask them/i);
  });
  it('a mail that is only about an order already placed is not refused', async () => {
    const { w, says } = eager();
    await says('We agree to start the pilot.');
    await w.owner(w.requests().at(-1)!.ref, true);
    expect(w.stage()).toBe('pilot_ordered');
    const before = w.sent.length;
    await w.writes('Good. We agree to start the pilot.');
    expect(w.stage()).toBe('pilot_ordered');
    expect(JSON.stringify(w.engine.db.prepare('SELECT tool_results FROM step ORDER BY seq DESC LIMIT 1').get())).not.toContain('refused');
    // Nothing goes to the customer or to delivery. The mail had no answer, so the owner hears of it.
    expect(w.sent.slice(before).map((a) => a.kind)).toEqual(['ask_owner']);
  });
});

describe('a blank the model forgot to fill in', () => {
  it.each(['Best,\n[Owner]', 'Hi [Name], thanks.', 'Regards, [Your Name]'])('never reaches a customer: %j', async (body) => {
    const w = world((agent) => (agent === 'conversation' ? [['send_mail', { subject: 'Re', body }]] : nothing));
    await w.prospect();
    await w.writes('Hello?');
    expect(w.mails()).toEqual([]);
  });
  it('is not confused with a list mark or a link', async () => {
    const w = world((agent) => (agent === 'conversation' ? [['send_mail', { subject: 'Re', body: 'See [1] and [Our notes](https://x.test).' }]] : nothing));
    await w.prospect();
    await w.writes('Hello?');
    expect(w.mails()).toHaveLength(1);
  });
});
