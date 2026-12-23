import type { Product } from '../registry/schemas.ts';
import { amountsIn } from './gate.ts';
import { moneyIn } from './money.ts';

/** A change to one product. Only what differs, so two changes in one message do not undo each other. */
export type ProductChange = { product_id: string; price?: { id: string; amount: number; terms?: string }; status?: Product['status'] };

export const applyChange = (p: Product, c: ProductChange): Product => ({
  ...p,
  status: c.status ?? p.status,
  prices: p.prices.map((x) => (x.id === c.price?.id ? { ...x, amount: c.price.amount, terms: c.price.terms ?? x.terms } : x)),
});

/** Prices that state any amount wait while this rule is in force: the owner wrote a price that is not recorded yet. */
export const PRICE_HOLD = 'OWNER-PRICE-HOLD';

const words = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
/** The one item whose words the owner used, or undefined when none or several fit. */
function named<T>(said: string, items: T[], score: (item: T, said: Set<string>) => number): T | undefined {
  const w = new Set(words(said));
  const scored = items.map((item) => ({ item, n: score(item, w) })).filter((x) => x.n > 0).sort((a, b) => b.n - a.n);
  return scored.length === 0 || scored[0]!.n === scored[1]?.n ? undefined : scored[0]!.item;
}

/** Can the owner's words mean only this change? If not, they are asked. Putting a product back on sale always asks. */
export function isClear(said: string, products: Product[], c: ProductChange): boolean {
  if (c.status === 'active') return false;
  if (c.status === 'paused') return /\b(pause|stop selling|stop offering|take .* off sale)\b/i.test(said) && named(said, products, (p, w) => words(p.id).filter((x) => w.has(x)).length)?.id === c.product_id;
  const items = products.flatMap((p) => p.prices.map((x) => ({ p, x })));
  const item = named(said, items, ({ p, x }, w) => (words(x.id).every((t) => w.has(t)) ? words(x.id).length + words(p.id).filter((t) => w.has(t)).length : 0));
  if (!item || item.p.id !== c.product_id || item.x.id !== c.price?.id) return false;
  const wrote = new Set([...amountsIn(said), ...moneyIn(said).map((m) => m.amount ?? NaN)]);
  wrote.delete(item.x.amount); // "from $1,500 to $1,800"
  return wrote.size === 1 && wrote.has(c.price.amount);
}
