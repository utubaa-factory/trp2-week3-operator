// npm run docs — writes OFFER.md, RULES.md and the generated tables from the registries, so a document cannot disagree with them.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { evidence } from './evidence.ts';
import { priceText } from '../src/policy/prices.ts';
import { readSeed, type Seed } from '../src/registry/registry.ts';
import type { Actions, Agent, EntryOf, Kind, Models, Owner, Product, Rule } from '../src/registry/schemas.ts';

const root = join(import.meta.dirname, '..');
const NOTE = '<!-- Written by `npm run docs` from registry/. Edit the registry entry, not this file. test/docs.test.ts fails if they differ. -->';
const entries = <K extends Kind>(seed: Seed, kind: K): EntryOf<K>[] => seed.filter((s) => s.kind === kind).map((s) => s.body as EntryOf<K>);
const cell = (s: string): string => s.replaceAll('|', '\\|');
const table = (head: string[], rows: string[][]): string => [head, head.map(() => '---'), ...rows].map((r) => `| ${r.map(cell).join(' | ')} |`).join('\n');
const TIER: Record<string, string> = { act: 'acts alone', act_and_tell: 'acts, then tells the owner', wait_for_owner: 'waits for the owner', never: 'never' };

export function offer(seed: Seed): string {
  const owner = entries(seed, 'owner')[0] as Owner;
  const product = (p: Product): string =>
    [
      `## ${p.title}`,
      `Registry entry: \`registry/products/${p.id}.yaml\`. Status: ${p.status}. Delivery channel: \`${p.delivery_channel}\`.`,
      ...(p.for ? [`**For whom.** ${p.for}`] : []),
      ...(p.delivers ? [`**What it delivers.** ${p.delivers}`] : []),
      `**Price.**\n\n${table(['Item', 'Price', 'Terms'], p.prices.map((x) => [`\`${x.id}\``, priceText(x), x.terms]))}`,
      p.evidence.length
        ? `**What it has shown.** These are the only claims a mail may make. The agent names the ones it used, and code refuses a name or a figure that is not here. Code cannot catch a claim that is worded freely and not named.\n\n${table(['Claim', 'Id', 'Evidence file'], p.evidence.map((e) => [e.claim, `\`${e.id}\``, `\`${e.file}\``]))}`
        : '**What it has shown.** Nothing yet. It has no evidence entries, so no mail may claim a result for it.',
      `**What it does not do.**\n\n${p.limits.map((l) => `- ${l.text}`).join('\n')}`,
    ].join('\n\n');
  return `# Offer

${NOTE}

${owner.name} sells these products. Prices are in ${owner.currency}. Nobody may offer a discount without the owner's yes (RULE-002).
Evidence paths that start with \`trp2-week2-harness/\` are in the owner's Week 2 repository, which is separate from this one.

${entries(seed, 'products').map((p) => product(p as Product)).join('\n\n')}
`;
}

export function rules(seed: Seed): string {
  const all = entries(seed, 'rules') as Rule[];
  const owners = new Map((entries(seed, 'owner') as Owner[]).map((o) => [o.id, o.name]));
  const scope = (r: Rule): string => (r.scope === undefined || r.scope === 'business' ? 'whole business' : r.scope.replace('product:', 'product '));
  const actions = (entries(seed, 'actions') as Actions[]).flatMap((a) => Object.entries(a.actions));
  return `# Rules

${NOTE}

${all.length} rules. Each is one file in \`registry/rules/\`. Code checks a rule twice: when an agent drafts an action and again just before it is
sent (\`src/policy/gate.ts\`). No model takes part. When several rules match, the strictest wins. "Guidance" is text the agents read; code does not check it.
Rules the owner adds during a run cover the whole business. A locked rule cannot change during a run, whoever asks.

${table(['Rule', 'What it says', 'If it matches', 'Locked', 'Owner', 'Scope'], all.map((r) => [r.id, r.text, r.tier ? TIER[r.tier]! : 'guidance', r.locked ? 'yes' : 'no', owners.get(r.owner ?? '') ?? '', scope(r)]))}

## What each action needs when no rule matches

An action that is not in this list is never allowed (\`registry/actions/actions.yaml\`).

${table(['Action', 'Default', 'Reaches a customer'], actions.map(([id, a]) => [`\`${id}\``, TIER[a.tier]!, a.contacts_person ? 'yes' : 'no']))}
`;
}

/** Tables inside documents people write: only the text between the markers is replaced. */
export const TABLES: Record<string, (seed: Seed) => string> = {
  agents: (seed) =>
    table(['Agent', 'Starts on', 'Tools', 'Models'], (entries(seed, 'agents') as Agent[]).filter((a) => !a.abstract).map((a) => [`\`${a.id}\``, a.triggers.map((t) => `\`${t}\``).join(', '), a.tools.map((t) => `\`${t}\``).join(', '), a.model_role])),
  budgets: (seed) => {
    const agents = (entries(seed, 'agents') as Agent[]).filter((a) => !a.abstract);
    const sources = [...new Set(agents.flatMap((a) => a.context.map((c) => c.source)))];
    return table(['Agent', ...sources, 'Sum'], agents.map((a) => [`\`${a.id}\``, ...sources.map((s) => String(a.context.find((c) => c.source === s)?.max_tokens ?? '–')), String(a.context.reduce((n, c) => n + c.max_tokens, 0))]));
  },
  models: (seed) => {
    const m = entries(seed, 'models')[0] as Models;
    return table(['Name', 'Provider', 'Model', 'Requests a day we allow ourselves', 'Used for'], Object.entries(m.models).map(([id, x]) => [`\`${id}\``, x.provider, x.model, String(x.rpd), Object.entries(m.roles).filter(([, ids]) => ids.includes(id)).map(([role, ids]) => `${role} (choice ${ids.indexOf(id) + 1})`).join(', ')]));
  },
};
export const fillTables = (text: string, seed: Seed): string =>
  text.replace(/(<!-- table:(\w+) -->\n)[\s\S]*?(<!-- \/table -->)/g, (_m, open: string, id: string, close: string) => {
    const made = TABLES[id] ? () => TABLES[id]!(seed) : evidence(seed, table)[id];
    if (!made) throw new Error(`no table ${id}`);
    return `${open}${made()}\n${close}`;
  });

export const WRITTEN = ['README.md', 'ARCHITECTURE.md', 'CONTEXT.md', 'FAILURES.md', 'RESULTS.md', 'AUTONOMY.md', 'CLAIMS.md'];
export function documents(seed: Seed): Record<string, string> {
  return { 'OFFER.md': offer(seed), 'RULES.md': rules(seed), ...Object.fromEntries(WRITTEN.map((f) => [f, fillTables(readFileSync(join(root, f), 'utf8').replaceAll('\r\n', '\n'), seed)])) };
}

if (process.argv[1] === import.meta.filename) for (const [f, text] of Object.entries(documents(readSeed(join(root, 'registry'))))) writeFileSync(join(root, f), text);
