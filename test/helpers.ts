import { join } from 'node:path';
import { Engine, type EngineOptions, type Service } from '../src/engine.ts';
import type { ActionInput } from '../src/policy/gate.ts';
import { readSeed } from '../src/registry/registry.ts';
import { openDb } from '../src/store/db.ts';

export const seed = readSeed(join(import.meta.dirname, '..', 'registry'));
export const S = 'run-1';

export const mail = (over: Partial<ActionInput> = {}): ActionInput => ({
  kind: 'send_mail', subject: 'hana', step: 'first', to: 'hana@fernway.test', payload: { body: 'Hello Hana' }, ...over,
});

/** A mail service that remembers every message it really delivered. */
export function fakeMail(over: Partial<Service> = {}) {
  const delivered: { key: string; action: ActionInput }[] = [];
  const service: Service = {
    idempotent: false,
    send: async ({ idemKey, action }) => { delivered.push({ key: idemKey, action }); return { id: delivered.length }; },
    find: async ({ idemKey }) => delivered.find((d) => d.key === idemKey) ?? null,
    ...over,
  };
  return { delivered, service };
}

export function setup(o: Partial<EngineOptions> & { path?: string } = {}) {
  const clock = { now: 1_000 };
  const { path = ':memory:', ...rest } = o;
  const engine = new Engine(openDb(path), { seed, now: () => clock.now, ...rest });
  if (!engine.sessions.get(S)) engine.sessions.start(S, {}, 0);
  return { engine, clock };
}
