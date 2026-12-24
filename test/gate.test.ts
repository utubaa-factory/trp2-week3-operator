import { describe, expect, it } from 'vitest';
import { Action, amountsIn, Gate, mentionsDiscount, type ActionInput } from '../src/policy/gate.ts';
import { KINDS } from '../src/registry/schemas.ts';
import { mail, priced, S, seed, setup } from './helpers.ts';

const tier = (a: ActionInput, e = setup().engine) => new Gate(e.db, e.registry).check(S, Action.parse(a), 0).tier;
const body = (text: string) => mail({ payload: { body: text } });

describe('amounts and discounts are read from the text', () => {
  it.each([
    ['The pilot is $1,500.', [1500]], ['USD 350 per change', [350]], ['1500 dollars, or 1.5k USD', [1500, 1500]],
    ['$1.5k fixed', [1500]], ['14 engineers, 120 tickets', []],
  ])('%s', (t, want) => expect(amountsIn(t)).toEqual(want));
  it.each(['40% off', '10 percent discount', 'a discount of 5', 'half price'])('discount: %s', (t) => expect(mentionsDiscount(t)).toBe(true));
  it('does not flag a plain refusal', () => expect(mentionsDiscount('There are no discounts.')).toBe(false));
});

describe('gate', () => {
  it('lets a current price through', () => {
    const { engine } = setup();
    expect(tier(priced(engine, 'The pilot is {{price:pilot}}.'), engine)).toBe('act');
  });
  it('blocks a text that does not match its draft and prices', () => {
    const { engine } = setup();
    expect(tier(priced(engine, 'The pilot is {{price:pilot}}.', { payload: { body: 'The pilot is $900 fixed.' } }), engine)).toBe('never');
  });
  it('holds any other amount', () => expect(tier(body('I can do $900.'))).toBe('wait_for_owner'));
  it("holds another product's price when the product is named", () =>
    expect(tier({ ...body('The pilot is $400.'), product_id: 'delivery-harness' })).toBe('wait_for_owner'));
  it('holds a discount', () => expect(tier(body('Here is 40% off.'))).toBe('wait_for_owner'));
  it('holds pilot orders', () => {
    const { engine } = setup();
    engine.db.prepare("INSERT INTO prospect (session_id,id,name,stage) VALUES (?,'fernway','F','pilot_agreed')").run(S);
    expect(tier({ kind: 'place_order', subject: 'fernway', step: 'pilot' }, engine)).toBe('wait_for_owner');
  });
  it('blocks figures nobody can back up, but not ones from the evidence', () => {
    expect(tier(body('It is 99% bug free.'))).toBe('never');
    expect(tier(body('Discovery found 17 out of 17 hidden requirements.'))).toBe('act');
  });
  it('blocks crossing a limit but allows denying it', () => {
    expect(tier(body('We are HIPAA certified, no problem.'))).toBe('never');
    expect(tier(body("We haven't shown any HIPAA certification."))).toBe('act');
  });
  it('blocks a claim without evidence', () => expect(tier(mail({ claims: ['hipaa'] }))).toBe('never'));
  it('allows a claim with evidence', () => expect(tier(mail({ claims: ['discovery-17'] }))).toBe('act'));
  it('blocks unknown actions and missing recipients', () => {
    expect(tier({ kind: 'delete_everything', subject: 'x', step: 'y' })).toBe('never');
    expect(tier(mail({ to: undefined }))).toBe('never');
  });
  it('asks the owner when a rule cannot be evaluated', () => {
    const { engine } = setup();
    engine.registry.put(S, 'rules', 'RULE-900', { id: 'RULE-900', text: 't', when: { fact: 'moon_phase', operator: 'equal', value: 'full' }, tier: 'never' }, 0, 'test');
    expect(tier(mail(), engine)).toBe('wait_for_owner');
  });
});

describe('registry', () => {
  it('keeps the current version when a change is invalid', () => {
    const { engine } = setup();
    expect(() => engine.registry.put(S, 'products', 'delivery-harness', { id: 'delivery-harness', prices: 'free' }, 5, 'test')).toThrow();
    expect(tier(priced(engine, 'The pilot is {{price:pilot}}.'), engine)).toBe('act');
  });
  it('applies a dated change only from its time, whatever order it was recorded in', () => {
    const { engine } = setup();
    const base = engine.registry.current(S, 'products', 0).find((p) => p.id === 'delivery-harness')!.body;
    const priced = (amount: number) => ({ ...base, prices: [{ id: 'pilot', amount, says: 'fixed', terms: 't' }] });
    engine.registry.put(S, 'products', base.id, priced(1700), 200, 'later');
    engine.registry.put(S, 'products', base.id, priced(1600), 100, 'earlier');
    const at = (ms: number) => engine.registry.current(S, 'products', ms).find((p) => p.id === base.id)!.body.prices[0]!.amount;
    expect([at(50), at(150), at(250)]).toEqual([1500, 1600, 1700]);
  });
  it('has seed entries of every kind', () => expect([...new Set(seed.map((s) => s.kind))].sort()).toEqual(Object.keys(KINDS).filter((k) => k !== 'templates').sort())); // templates are approved during a run
});
