import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { describe, expect, it } from 'vitest';
import { inventedTeams, worldPeople } from '../sim/personas.ts';

type P = { id: string; name: string; role: string; side: string; company: string; facts?: { share: string; text: string }[] };
const world = YAML.parse(readFileSync(join(import.meta.dirname, '..', 'world', 'world.yaml'), 'utf8')) as { context: { people: P[]; companies: { id: string; name: string }[] } };
const all = [...worldPeople(), ...inventedTeams()];

describe('the simulated market', () => {
  it('has the buyers of the interim world, as that world describes them', () => {
    const market = world.context.people.filter((p) => p.side === 'market');
    expect(worldPeople().map(({ id, name, role, company, notes }) => ({ id, name, role, company, notes }))).toEqual(
      market.map((p) => ({ id: p.id, name: p.name, role: p.role, company: world.context.companies.find((c) => c.id === p.company)!.name, notes: (p.facts ?? []).filter((f) => f.share === 'free').map((f) => f.text).join(' ') })));
  });
  it('has at least 30 teams, at least 5 of them hard, and buyers for both products', () => {
    const teams = new Set(all.map((p) => p.company));
    expect(teams.size).toBeGreaterThanOrEqual(30);
    expect(new Set(all.filter((p) => p.hard).map((p) => p.company)).size).toBeGreaterThanOrEqual(5);
    for (const kind of ['buyer', 'audit_buyer', 'not_a_fit']) expect(all.some((p) => p.kind === kind)).toBe(true);
  });
  it('repeats no person and no address', () => {
    for (const key of ['id', 'email', 'name'] as const) expect(new Set(all.map((p) => p[key])).size).toBe(all.length);
  });
});
