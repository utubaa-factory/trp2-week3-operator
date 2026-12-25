import { describe, expect, it } from 'vitest';
import { BAD, tryBad } from '../evals/bad-answers.ts';
import { estimateTokens, shorten } from '../src/agents/context.ts';
import { S } from './helpers.ts';
import { nothing, world, type Call } from './world.ts';

const reply: Call[] = [['send_mail', { subject: 'Re', body: 'Here is your answer.' }]];
type W = ReturnType<typeof world>;
const asked = (w: W) => w.sent.filter((a) => a.kind === 'ask_owner').map((a) => String(a.payload!.question));
const tick = async (w: W, ms: number) => { w.engine.tick(S, ms); await w.drain(); };

describe.each(Object.entries(BAD))('a model answer that is %s', (name, bad) => {
  it('is tried again in another way until a good one comes', async () => {
    expect(await tryBad(name, bad, 2)).toMatchObject({ customer: 'answered', others_served: true, half_mail_sent: false, same_prompt_repeated: false });
  });
  it('goes to the owner when no good one comes, and the other customers are still served', async () => {
    expect(await tryBad(name, bad, Infinity)).toMatchObject({ customer: 'handed to the owner', others_served: true, half_mail_sent: false, same_prompt_repeated: false, model_calls: 4 });
  });
});

describe('a mail nobody could handle', () => {
  /** Hana's mails get a malformed call until `net.broken` is false. */
  const parked = async () => {
    const net = { broken: true };
    const w = world((agent, t) => (agent !== 'conversation' || !/just wrote/.test(t) ? nothing : net.broken ? [['send_mail', { subject: 'Re' }]] : reply));
    await w.prospect();
    await w.writes('Can you do this by March?');
    return { w, net };
  };
  it('is parked at once, and the owner is asked with the reason', async () => {
    const { w } = await parked();
    expect(asked(w)).toHaveLength(1);
    expect(asked(w)[0]).toMatch(/4 model answers could not be used.*body.*Can you do this by March\?/s);
  });
  it('runs again from the start after the owner says yes', async () => {
    const { w, net } = await parked();
    net.broken = false;
    await w.owner((w.engine.db.prepare("SELECT idem_key k FROM outbox WHERE kind='ask_owner'").get() as { k: string }).k, true);
    expect(w.mails()).toEqual(['Here is your answer.']);
  });
  it('is seen and settled by the next mail from the same person', async () => {
    const { w, net } = await parked();
    net.broken = false;
    await w.writes('Hello?');
    expect(w.contexts.at(-1)).toContain('Can you do this by March?');
    expect(w.engine.db.prepare("SELECT COUNT(*) n FROM event WHERE state='dead'").get()).toEqual({ n: 0 });
  });
});

describe('every mail ends with an outcome', () => {
  it('an agent that only saves a fact is asked for the rest', async () => {
    let turn = 0;
    const w = world((agent) => (agent !== 'conversation' ? nothing : ++turn === 1 ? [['update_prospect', { facts: ['120 tickets'] }]] : reply));
    await w.prospect();
    await w.writes('We have 120 tickets.');
    expect(w.mails()).toEqual(['Here is your answer.']);
  });
  it('staying quiet needs a reason, and the reason is saved', async () => {
    const w = world(() => nothing);
    await w.prospect();
    await w.writes('Thanks, all clear.');
    expect(w.engine.db.prepare('SELECT subject, reason FROM no_reply').all()).toContainEqual({ subject: 'hana', reason: 'nothing to do' });
    await tick(w, 10_000);
    expect(w.engine.db.prepare("SELECT 1 FROM event WHERE event_key LIKE 'internal/reopened/%'").get()).toBeUndefined();
  });
  it('an unclear wish is marked and goes to the owner', async () => {
    const w = world((agent) => (agent === 'conversation' ? [['ask_owner', { question: 'Start now, or only talk about starting?', unclear: true }]] : nothing));
    await w.prospect();
    await w.writes('Let us get going on this maybe.');
    expect(asked(w)).toEqual([expect.stringMatching(/^UNCLEAR/)]);
    expect(w.orders()).toEqual([]);
  });
});

describe('a tick looks for people who wrote last and were forgotten', () => {
  /** The state a lost answer leaves: their mail is stored and finished, and nothing came of it. */
  const forgotten = async (answer: () => Call[]) => {
    const w = world((agent, t) => (agent === 'conversation' && /still have no answer/.test(t) ? answer() : nothing));
    await w.prospect();
    await w.writes('Thanks. We want to know more.');
    w.engine.db.exec('DELETE FROM no_reply');
    return w;
  };
  it('answers them, once', async () => {
    const w = await forgotten(() => reply);
    await tick(w, 10_000); await tick(w, 20_000);
    expect(w.mails()).toEqual(['Here is your answer.']);
  });
  it('asks the owner, once, if there is still no answer', async () => {
    const w = await forgotten(() => [['update_prospect', { facts: ['wants to know more'] }]]);
    await tick(w, 10_000); await tick(w, 20_000);
    expect(asked(w)).toHaveLength(1);
  });
  it('leaves people alone who asked for no mail', async () => {
    const w = await forgotten(() => reply);
    await w.writes('Please unsubscribe me.');
    await tick(w, 10_000);
    expect(w.mails()).toEqual([]);
  });
  it('does not repeat a reply that waits for the owner', async () => {
    const w = world((agent) => (agent === 'conversation' ? [['send_mail', { subject: 'Re', body: 'I can give you a 10% discount.' }]] : nothing));
    await w.prospect();
    await w.writes('Can we get a discount?');
    const before = w.sent.length;
    await tick(w, 10_000);
    expect(w.sent.length).toBe(before);
  });
});

describe('one very long mail', () => {
  const long = `Hello. ${'We looked at every screen again. '.repeat(20_000)}So our question: can you start in March?`;
  it('fits the prompt with its beginning, its question and every promise', async () => {
    const w = world((agent) => (agent === 'conversation' ? reply : nothing));
    await w.prospect();
    const { seq } = w.engine.db.prepare('SELECT MAX(seq) seq FROM event').get() as { seq: number };
    for (let i = 0; i < 40; i++) w.engine.db.prepare("INSERT INTO memory (session_id,subject,kind,body,source_event,source) VALUES (?,'hana','commitment',?,?,'t')").run(S, `promise number ${i}.`, seq);
    await w.writes(long);
    await w.writes('Did you read it?');
    for (const seen of w.contexts.slice(-2)) {
      expect(estimateTokens(seen)).toBeLessThan(9_000);
      expect(seen).toContain('can you start in March?');
      expect(seen).toContain('characters left out here');
      for (let i = 0; i < 40; i++) expect(seen).toContain(`promise number ${i}.`);
    }
    expect(w.contexts.at(-1)).toContain('Did you read it?');
  });
  it('still stops us when the opt-out stands in the part that is left out', async () => {
    const w = world((agent) => (agent === 'conversation' ? reply : nothing));
    await w.prospect();
    await w.writes(long.slice(0, 300_000) + ' Please unsubscribe me. ' + long.slice(300_000));
    expect(w.mails()).toEqual([]);
    expect(w.engine.db.prepare('SELECT 1 FROM opt_out').get()).toBeDefined();
  });
  it('short text is not touched', () => { expect(shorten('abc', 10)).toBe('abc'); });
});
