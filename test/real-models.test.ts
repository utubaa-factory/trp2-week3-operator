import { describe, expect, it } from 'vitest';
import { crossesLimit, figuresIn, mentionsDiscount } from '../src/policy/gate.ts';
import { moneyIn } from '../src/policy/money.ts';
import { FreeTierRouter, ProviderBusy, type CallOne } from '../src/model/model.ts';
import type { Models } from '../src/registry/schemas.ts';
import type { ModelMessage } from 'ai';
import { openDb } from '../src/store/db.ts';
import { nothing, world, type Call } from './world.ts';

/** Everything here was first seen, or made possible, by a run on real models. */
describe('typographic characters real models write', () => {
  it('do not turn a count into an amount of money', () => {
    expect(moneyIn('You have about 120 route\u2011planning tickets.')).toEqual([]);
  });
  it.each(['\u2010', '\u2011', '\u2012', '\u2013', '\u2212'])('do not hide a discount, a limit or a figure (%j)', (dash) => {
    expect(mentionsDiscount(`A half${dash}price pilot`)).toBe(true);
    expect(crossesLimit(`We are bug${dash}free.`, ['bug-free'])).toBeDefined();
  });
  it('do not hide a figure behind a special space', () => {
    expect(figuresIn('We caught 17\u202Fof\u202F17 and 99\u00A0%.')).toEqual(['17 of 17', '99%']);
  });
});

const table: Models = {
  id: 'models',
  providers: { p: { base_url: 'https://p.test', key_env: 'K' } },
  models: { a: { provider: 'p', model: 'a', rpm: 100, rpd: 100, tpm: 8000, usd_in: 0, usd_out: 0 }, b: { provider: 'p', model: 'b', rpm: 100, rpd: 100, usd_in: 0, usd_out: 0 } },
  bad_answer_tries: 4,
  roles: { fast: ['a', 'b'] },
};
const req = { agent: 'x', system: 's'.repeat(12_000), messages: [], tools: [], maxOutputTokens: 1000 };
const answer = { text: '', toolCalls: [], messages: [], inputTokens: 5000, outputTokens: 500 };

describe('the free-tier router', () => {
  it('keeps the reason a call failed', async () => {
    const db = openDb(':memory:');
    const call: CallOne = async (m) => { if (m.model === 'a') throw new ProviderBusy(null, 'HTTP 429: tokens per minute'); return answer; };
    const r = await new FreeTierRouter(db, call, { K: 'k' }, () => 1_000).generate('fast', req, table);
    expect(r.model).toBe('b');
    expect(db.prepare('SELECT model, ok, error FROM model_call ORDER BY rowid').all().map((x) => ({ ...x }))).toEqual([{ model: 'a', ok: 0, error: 'HTTP 429: tokens per minute' }, { model: 'b', ok: 1, error: null }]);
  });
  it('moves on before it would pass the tokens-per-minute limit', async () => {
    const used: string[] = [];
    let now = 1_000;
    const router = new FreeTierRouter(openDb(':memory:'), async (m) => { used.push(m.model); return answer; }, { K: 'k' }, () => now);
    await router.generate('fast', req, table);
    await router.generate('fast', req, table);
    now += 61_000;
    await router.generate('fast', req, table);
    expect(used).toEqual(['a', 'b', 'a']);
  });
});

describe('a provider that keeps failing', () => {
  it('is left alone for longer each time, and tried normally again once it answers', async () => {
    const tried: number[] = [];
    let now = 0;
    let down = true;
    const router = new FreeTierRouter(openDb(':memory:'), async (m) => {
      if (m.model !== 'a') return answer;
      tried.push(now / 60_000);
      if (down) throw new Error('timed out');
      return { ...answer, inputTokens: 1, outputTokens: 1 };
    }, { K: 'k' }, () => now);
    for (let minute = 0; minute <= 16; minute++) { now = minute * 60_000; down = minute < 15; await router.generate('fast', req, table); }
    expect(tried).toEqual([0, 1, 3, 7, 15, 16]);
  });
});

describe('a conversation that moves from one model to another', () => {
  const history: ModelMessage[] = [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'private thoughts' }, { type: 'tool-call', toolCallId: '1', toolName: 't', input: {} }, { type: 'tool-call', toolCallId: '2', toolName: 't', input: {} }] },
    { role: 'tool', content: [{ type: 'tool-result', toolCallId: '1', toolName: 't', output: { type: 'text', value: 'no' } }, { type: 'tool-result', toolCallId: '2', toolName: 't', output: { type: 'text', value: 'no' } }] },
    { role: 'assistant', content: [{ type: 'tool-call', toolCallId: '3', toolName: 't', input: {}, providerOptions: { p: { thoughtSignature: 'its own' } } }] },
    { role: 'assistant', content: [{ type: 'reasoning', text: 'only thoughts' }] },
  ];
  const sentTo = async (provider: object): Promise<string> => {
    let sent: ModelMessage[] = [];
    const t: Models = { ...table, providers: { p: { ...table.providers.p!, ...provider } } };
    await new FreeTierRouter(openDb(':memory:'), async (_m, r) => { sent = r.messages; return answer; }, { K: 'k' }).generate('fast', { ...req, messages: history }, t);
    expect(sent.every((m) => m.content.length > 0)).toBe(true);
    return JSON.stringify(sent);
  };
  it("leaves out another model's reasoning, which some providers reject", async () => {
    const sent = await sentTo({});
    expect(sent).not.toContain('thoughts');
    expect(sent.match(/"tool-call"/g)).toHaveLength(3);
    expect(sent.match(/thoughtSignature/g)).toHaveLength(1);
  });
  it('marks calls another model made, for a provider that needs every call signed, and keeps its own signatures', async () => {
    const sent = await sentTo({ foreign_call_signature: 'stand-in' });
    expect(sent.match(/stand-in/g)).toHaveLength(1); // only the first call of a message carries one
    expect(sent).toContain('its own');
  });
});

describe('a template meant for many people', () => {
  const qualify: Call[] = [['update_prospect', { stage: 'qualified', product_id: 'delivery-harness' }]];
  const proposing = (body: string, subject = 'Your backlog') => world((agent) => (agent === 'research' ? qualify : agent === 'outreach' ? [['propose_template', { subject, body, claims: [] }]] : nothing));
  it.each([
    ['their first name', 'Hana, how big is the backlog at {{company}}?'],
    ['their company', 'Hi {{name}}, how big is the backlog at Fernway?'],
    ['a detail only true of them', 'Hi {{name}}, do your 137 tickets keep coming back?'],
  ])('is refused when it names %s', async (_what, body) => {
    const w = proposing(body);
    await w.prospect({ name: 'Hana Okafor', company: 'Fernway Logistics', notes: 'Backlog is about 137 tickets' });
    expect(w.requests()).toEqual([]);
    expect(w.mails()).toEqual([]);
  });
  it('is asked about when it fits anyone', async () => {
    const w = proposing('Hi {{name}}, how big is the backlog at {{company}}?');
    await w.prospect({ name: 'Hana Okafor', company: 'Fernway Logistics', notes: 'Backlog is about 137 tickets' });
    expect(w.requests()).toHaveLength(1);
  });
});
