import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { callLive } from '../src/model/live.ts';
import { FreeTierRouter } from '../src/model/model.ts';
import { readSeed } from '../src/registry/registry.ts';
import { Models } from '../src/registry/schemas.ts';
import { openDb } from '../src/store/db.ts';

/**
 * Seen on 23 Dec 2026: Gemini thinks before it answers, and the thinking counts against max_tokens. It used all 2,000
 * and stopped (finish_reason "length") before its tool call. Its usage leaves the thinking out of completion_tokens;
 * only total_tokens has it. This server does the same.
 */
type Body = { model: string; max_tokens: number; reasoning_effort?: string };
const ANSWER = 50;
let server: Server;
let url = '';
let thinks = 0;
let asked: Body[] = [];
beforeAll(async () => {
  server = createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    const body = JSON.parse(raw) as Body;
    asked.push(body);
    const fits = thinks + ANSWER <= body.max_tokens;
    const message = fits
      ? { role: 'assistant', content: null, tool_calls: [{ id: '1', type: 'function', function: { name: 'no_action', arguments: '{}' } }] }
      : { role: 'assistant', content: null };
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({
      id: 'x', object: 'chat.completion', created: 0, model: body.model,
      choices: [{ index: 0, message, finish_reason: fits ? 'tool_calls' : 'length' }],
      usage: { prompt_tokens: 100, completion_tokens: fits ? ANSWER : 0, total_tokens: 100 + (fits ? thinks + ANSWER : body.max_tokens) },
    }));
  });
  await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});
afterAll(() => { server.close(); });

const registry = Models.parse(readSeed(join(import.meta.dirname, '..', 'registry')).find((s) => s.kind === 'models')!.body);
const ask = (id: string, thinking: number) => {
  thinks = thinking;
  asked = [];
  const m = registry.models[id]!;
  const table: Models = { ...registry, providers: { ...registry.providers, [m.provider]: { ...registry.providers[m.provider]!, base_url: url, key_env: 'K' } }, roles: { r: [id] } };
  const req = { agent: 'x', system: 's', messages: [{ role: 'user' as const, content: 'go' }], tools: [{ name: 'no_action', description: 'd', input: z.object({}) }], maxOutputTokens: 2000 };
  return new FreeTierRouter(openDb(':memory:'), callLive, { K: 'k' }).generate('r', req, table);
};
const gemini = Object.entries(registry.models).filter(([, m]) => m.provider === 'gemini').map(([id]) => id);

describe.each(gemini)('%s, which thinks before it answers', (id) => {
  it('still has room for its tool call after thinking', async () => {
    const r = await ask(id, 2000);
    expect(r.toolCalls.map((c) => c.name)).toEqual(['no_action']);
    expect(asked[0]!.reasoning_effort).toBe('low');
  });
  it('is counted with its thinking, which is billed as output', async () => {
    const r = await ask(id, 1000);
    expect(r.outputTokens).toBe(1000 + ANSWER);
    expect(r.listUsd).toBeCloseTo((100 * registry.models[id]!.usd_in + 1050 * registry.models[id]!.usd_out) / 1e6, 10);
  });
  it('says so when the limit cut the reply off', async () => {
    await expect(ask(id, 1_000_000)).rejects.toThrow(/cut off at its limit of \d+ tokens/);
  });
});

it('a model without thinking settings is asked exactly as before', async () => {
  await ask('groq-oss', 0);
  expect(asked[0]).toMatchObject({ max_tokens: 2000 });
  expect(asked[0]).not.toHaveProperty('reasoning_effort');
});
