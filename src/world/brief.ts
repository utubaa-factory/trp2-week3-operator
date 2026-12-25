import type { Product, Rule } from '../registry/schemas.ts';

/** Reads the owner's pages of one run. Plain code, so no model stands between the owner's price and ours; what does not fit is left out. */
type Price = Product['prices'][number];
export type BriefProduct = Pick<Product, 'id' | 'title' | 'prices'> & { delivers?: string };

const slug = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 62);
const BULLET = /^\s*[-*•]\s*([A-Za-z0-9][A-Za-z0-9-]{0,62}):\s+(.+)$/;
/** "Pilot price: $4,000 (400000 cents)", "pilot add-on $400/month". */
const PRICE = /([^$.,()]+?):?\s*\$\s*(\d[\d,]*(?:\.\d+)?)(?:\s*(?:\/|per\s+)\s*([a-z]+))?(?:\s*\((\d+)\s*cents\))?/gi;

function pricesIn(text: string): Price[] | null {
  const out: Price[] = [];
  for (const m of text.matchAll(PRICE)) {
    const amount = Number(m[2]!.replaceAll(',', ''));
    // The page says it twice; if the two differ, neither is a price we may quote.
    if (m[4] !== undefined && Math.round(amount * 100) !== Number(m[4])) return null;
    const label = m[1]!.trim().toLowerCase().replace(/\s+price$/, '');
    const id = slug(label);
    if (!id || out.some((p) => p.id === id)) return null;
    const what = label === 'price' ? '' : `for the ${label}`;
    out.push({ id, amount, says: [m[3] ? `per ${m[3].toLowerCase()}` : '', what].filter(Boolean).join(' ') || 'in total', terms: `${m[1]!.trim()} in the owner brief` });
  }
  return out;
}

export function readProducts(page: string): BriefProduct[] {
  return page.split('\n').flatMap((line) => {
    const m = BULLET.exec(line);
    const prices = m && pricesIn(m[2]!);
    if (!m || !prices?.length) return [];
    const [, title, about] = /^([^(.$]+?)\s*(?:\(([^)]*)\))?\s*(?:\.|$)/.exec(m[2]!) ?? [];
    return [{ id: m[1]!, title: title ?? m[1]!, prices, ...(about ? { delivers: about } : {}) }];
  });
}

const DENIAL = /\b(?:do not|don't|cannot|never)\s+(?:currently\s+)?(?:hold|claim|offer|support|promise|have|provide)\s+(.+)$/i;
/** One name in "FedRAMP, HIPAA BAA, on-prem air-gapped deployment, or dedicated HSM", and the shorter ways to say it. */
const termsOf = (name: string): string[] => {
  const whole = name.toLowerCase().replace(/^(?:a|an|any|the)\s+/, '').replace(/\s+(?:support|deployments?)$/, '').trim();
  return [whole, ...(whole.match(/\b[a-z]+-[a-z]+\b/g) ?? [])].filter((t) => t.length >= 3);
};

export function readEvidence(page: string): { evidence: Product['evidence']; limits: Product['limits'] } {
  const evidence = page.split('\n').flatMap((line) => {
    const m = BULLET.exec(line);
    return m && !m[2]!.includes('$') ? [{ id: m[1]!, claim: m[2]!.split(/\s*NOTE:/)[0]!, file: m[1]! }] : [];
  });
  const limits = page.split(/\n|\.(?=\s|$)|NOTE:/).flatMap((s) => {
    const m = DENIAL.exec(s.trim());
    if (!m || /^\s*R\d/.test(s)) return [];
    const terms = [...new Set(m[1]!.split(/,\s*(?:(?:or|and)\s+)?|\s+(?:or|and)\s+/).flatMap(termsOf))];
    return [{ text: `We do not have: ${m[1]!.trim()}.`, terms }];
  });
  return { evidence, limits };
}

/** "R3. When a prospect asks ..." */
export const readRules = (page: string): Rule[] =>
  page.split('\n').flatMap((line) => {
    const m = /^\s*(?:[-*]\s*)?([A-Z]{1,3}\d+)[.:)]\s+(.+)$/.exec(line);
    return m ? [{ id: `BRIEF-${m[1]!}`, text: m[2]!.trim(), owner: 'owner', scope: 'business' }] : [];
  });
