import { describe, expect, it } from 'vitest';
import { Action, Gate } from '../src/policy/gate.ts';
import { Registry } from '../src/registry/registry.ts';
import { Rule } from '../src/registry/schemas.ts';
import { openDb } from '../src/store/db.ts';
import { seed } from './helpers.ts';

const tier = (scope: string | undefined, product_id: string | undefined): string => {
  const db = openDb(':memory:');
  db.prepare("INSERT INTO session (id,state,envelope,started_at) VALUES ('s','running','{}','')").run();
  const registry = new Registry(db);
  registry.seed('s', seed);
  registry.put('s', 'rules', 'TEST-1', { id: 'TEST-1', text: 'No notes.', scope, when: { fact: 'kind', operator: 'equal', value: 'notify_owner' }, tier: 'never' }, 0, 'test');
  return new Gate(db, registry).check('s', Action.parse({ kind: 'notify_owner', subject: 'owner', step: 'x', product_id }), 0).tier;
};

describe('the scope of a rule', () => {
  it.each([
    ['the whole business', undefined, 'delivery-harness', 'never'],
    ['its own product', 'product:delivery-harness', 'delivery-harness', 'never'],
    ['another product', 'product:backlog-audit', 'delivery-harness', 'act'],
    ['an action that names no product, to be safe', 'product:backlog-audit', undefined, 'never'],
  ])('%s', (_what, scope, product, expected) => expect(tier(scope, product)).toBe(expected));
  it('is the business or one product, nothing else', () => {
    expect(Rule.safeParse({ id: 'A', text: 'x', scope: 'everyone' }).success).toBe(false);
  });
  it('every rule we start with names its owner and its scope', () => {
    const rules = seed.filter((s) => s.kind === 'rules').map((s) => s.body as Rule);
    expect(rules.filter((r) => !r.owner || !r.scope).map((r) => r.id)).toEqual([]);
  });
});
