import type { Need, WorldNeeds } from '../registry/schemas.ts';

type Json = Record<string, unknown>;
export type WorldTool = { name: string; description: string; input_schema: Json; read_only?: boolean };
/** How to fill one tool: its property names, and which of our facts goes in each. `fixed` are values the schema leaves no choice about. */
export type Fit = { tool: string; args: Record<string, string>; fixed: Json };
export type Match = { fits: Fit[]; why: string | null };

const snake = (s: string): string => s.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toLowerCase();
const one = (w: string): string => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
const words = (s: string): string => ` ${snake(s).split('_').map(one).join(' ')} `;
const has = (text: string, list: string[]): boolean => list.some((w) => text.includes(words(w)));

function tryFit(need: Need, t: WorldTool): { fit: Fit; score: number } | string | null {
  const [name, about] = [words(t.name), words(t.description)];
  if (has(name, need.not) || (t.read_only === true && !need.read)) return null;
  const hit = (list: string[]): number => (has(name, list) ? 3 : has(about, list) ? 1 : 0);
  const [verb, thing] = [hit(need.verbs), hit(need.things)];
  if (!verb || !thing) return null;

  const props = (t.input_schema.properties ?? {}) as Record<string, Json>;
  const required = (t.input_schema.required ?? []) as string[];
  const args: Record<string, string> = {};
  const fixed: Json = {};
  const used = new Set<string>();
  for (const [fact, names] of Object.entries(need.fields)) {
    const mine = names.flatMap((n) => Object.keys(props).filter((p) => snake(p) === n && !(p in args)));
    // The best name for each fact, and every other one the tool insists on.
    for (const p of mine.filter((x, i) => i === 0 || required.includes(x))) { args[p] = fact; used.add(fact); }
  }
  for (const p of required.filter((x) => !(x in args))) {
    const s = props[p] ?? {};
    const only = 'const' in s ? s.const : Array.isArray(s.enum) && s.enum.length === 1 ? s.enum[0] : s.default;
    if (only === undefined) return `${t.name} requires ${p}, which we do not have`;
    fixed[p] = only;
  }
  const lacks = need.must.find((m) => !m.split('|').some((f) => used.has(f)));
  if (lacks) return `${t.name} takes no ${lacks.replaceAll('|', ' or ')}`;
  const unsure = required.filter((p) => need.sometimes.includes(args[p] ?? '')).length;
  return { fit: { tool: t.name, args, fixed }, score: verb + thing + used.size / 4 - 2 * unsure };
}

/** Finds the tool for each need. A write needs one clear winner; a read may try several, best first. */
export function matchTools(w: WorldNeeds, tools: WorldTool[]): Record<string, Match> {
  return Object.fromEntries(Object.entries(w.needs).map(([id, need]) => {
    const tried = tools.map((t) => tryFit(need, t));
    const fits = tried.filter((x) => x !== null && typeof x !== 'string').sort((a, b) => b.score - a.score);
    const reasons = tried.filter((x) => typeof x === 'string');
    if (need.read && fits.length) return [id, { fits: fits.map((f) => f.fit), why: null }];
    if (!fits[0]) return [id, { fits: [], why: `no tool in this world fits ${id}${reasons.length ? ` (${reasons.join('; ')})` : ''}` }];
    if (fits[1] && fits[1].score === fits[0].score) return [id, { fits: [], why: `no tool in this world fits ${id}: ${fits.filter((f) => f.score === fits[0]!.score).map((f) => f.fit.tool).join(' and ')} fit equally well` }];
    return [id, { fits: [fits[0].fit], why: null }];
  }));
}

/** The arguments of one call. Facts we lack are left out; the schema check then decides if that is allowed. */
export function fill(fit: Fit, schema: Json, facts: (fact: string, property: string) => unknown): Json {
  const props = (schema.properties ?? {}) as Record<string, Json>;
  const out: Json = { ...fit.fixed };
  for (const [p, fact] of Object.entries(fit.args)) {
    const s = props[p] ?? {};
    // "to" may want an id instead of an address; only its description tells.
    const about = String(s.description ?? '');
    const v = fact === 'email' && /\bid\b/i.test(about) && !/mail|address/i.test(about) ? facts('person_id', p) : facts(fact, p);
    if (v === undefined || v === null) continue;
    const types = [s.type].flat();
    out[p] = types.includes('array') && !types.includes('string') ? [v] : types.includes('object') && !types.includes('string') ? { text: v } : v;
  }
  return out;
}
