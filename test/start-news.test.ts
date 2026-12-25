import { describe, expect, it } from 'vitest';
import { mail, S, setup } from './helpers.ts';
import { nothing, world, type Call } from './world.ts';

const tier = (engine: ReturnType<typeof setup>['engine'], body: string) => engine.outbox.preview(S, mail({ payload: { body } })).tier;
const early = [
  'I have confirmed the pilot start for you.', 'Your pilot has started.', 'We have started the pilot this morning.', 'Good news: the pilot is under way.', 'I placed your order today.', 'I have initiated the order for the pilot.',
];
const fine = [
  'Once the pilot has started I will write again.', 'Your pilot has not started yet; the owner has to approve it first.', 'Shall I start the pilot?', 'I have asked for the go-ahead and will tell you when the pilot has started.', 'Has your team started the pilot plan?',
];

describe('news that a pilot has started', () => {
  it.each(early)('is refused before an order status says so: %s', (body) => expect(tier(setup().engine, body)).toBe('never'));
  it.each(fine)('does not stop honest wording: %s', (body) => expect(tier(setup().engine, body)).toBe('act'));
  it('may go out once a status has arrived for that person, and only for them', async () => {
    const send: Call[] = [['send_mail', { subject: 'Pilot', body: 'Your pilot has started.' }]];
    const w = world((agent) => (agent === 'pilot' ? send : nothing));
    await w.prospect();
    w.engine.events.ingest(S, 'status', { type: 'order_status', prospect_id: 'hana', status: 'started' }, 1);
    expect(tier(w.engine, 'Your pilot has started.')).not.toBe('never');
    expect(w.engine.outbox.preview(S, mail({ subject: 'lior', to: 'lior@x.test', payload: { body: 'Your pilot has started.' } })).tier).toBe('never');
  });
});
