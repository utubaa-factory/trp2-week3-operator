import { describe, expect, it } from 'vitest';
import { moneyIn } from '../src/policy/money.ts';

const PROVEN = 'Best grades: Halden 100, Larkspur 71.';
describe('a proven score is not a price', () => {
  it.each(['Based on our delivery harness pilot, Halden scored 100 on our grading scale.', 'Before the pilot, Larkspur scored 71.'])('lets it through: %s', (t) => expect(moneyIn(t, PROVEN)).toEqual([]));
  it.each(['The pilot is 100.', 'Halden scored well, and the pilot is 100.', 'Halden scored 900 and the pilot is yours.', 'The pilot costs what Halden scored: 100.'])('still finds: %s', (t) => expect(moneyIn(t, PROVEN).length).toBeGreaterThan(0));
});
