import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { readSeed } from '../src/registry/registry.ts';
import type { Models } from '../src/registry/schemas.ts';

/** Every free model we rely on must have answered real agent questions in the newest check (npm run check:models). */
const root = join(import.meta.dirname, '..');
const table = readSeed(join(root, 'registry')).find((s) => s.kind === 'models')!.body as Models;
const checks = join(root, 'evals', 'models');
type Result = { id: string; model: string; usable: number; of: number; stated_limits: { requests_per_day?: number; tokens_per_minute?: number } | null };
const newest = JSON.parse(readFileSync(join(checks, readdirSync(checks).sort().at(-1)!), 'utf8')) as { results: Result[] };
const seen = new Map(newest.results.map((r) => [r.model, r]));

describe('the free models in the registry', () => {
  it.each(Object.entries(table.models))('%s worked when last checked, within the limits its provider states', (_id, m) => {
    const r = seen.get(m.model);
    expect(r, 'not checked').toBeDefined();
    expect(r!.usable, `usable answers of ${r!.of}`).toBeGreaterThanOrEqual(2);
    expect(m.rpd).toBeLessThanOrEqual(r!.stated_limits?.requests_per_day ?? Infinity);
    expect(m.tpm ?? Infinity).toBeLessThanOrEqual(r!.stated_limits?.tokens_per_minute ?? Infinity);
  });
  it.each(Object.entries(table.roles))('role %s survives the loss of any one provider', (_role, ids) => {
    expect(new Set(ids.map((id) => table.models[id]!.provider)).size).toBeGreaterThanOrEqual(2);
  });
  it('has no model that no role uses', () => {
    expect(Object.keys(table.models).filter((id) => !Object.values(table.roles).flat().includes(id))).toEqual([]);
  });
});
