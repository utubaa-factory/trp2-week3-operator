import { sha256 } from '../hash.ts';
import type { Registry } from '../registry/registry.ts';
import type { Db } from '../store/db.ts';

/** A registry price as an action used it. `version` is the product version it was read from. */
export type Quote = { product_id: string; price_id: string; amount: number; says: string; terms: string; version: string };

const PLACEHOLDER = /\{\{\s*price:([A-Za-z0-9-]+)\s*\}\}/g;
export const placeholdersIn = (text: string): string[] => [...text.matchAll(PLACEHOLDER)].map((m) => m[1]!);
export const priceText = (q: { amount: number; says: string }): string => `$${q.amount.toLocaleString('en-US')} ${q.says}`;
/** The label travels with the amount, so one item's price cannot be passed off as another's. */
export const render = (draft: string, quotes: Quote[]): string =>
  draft.replace(PLACEHOLDER, (whole, id: string) => { const q = quotes.find((x) => x.price_id === id); return q ? priceText(q) : whole; });
export const withoutPrices = (draft: string): string => draft.replace(PLACEHOLDER, 'the listed price');

/** The only place that answers "what does this cost this person now": the registry, or an old quote the owner chose to honor. */
export class Prices {
  constructor(private readonly db: Db, private readonly registry: Registry) {}

  /** Current prices of the active products, or of one of them. */
  list(sessionId: string, subject: string | null, nowMs: number, productId?: string): Quote[] {
    const honored = this.db.prepare('SELECT product_id, price_id, amount, terms FROM honored_quote WHERE session_id=? AND subject=?').all(sessionId, subject ?? '') as { product_id: string; price_id: string; amount: number; terms: string }[];
    return this.registry
      .current(sessionId, 'products', nowMs)
      .filter((p) => p.body.status === 'active' && (!productId || p.id === productId))
      .flatMap((p) => p.body.prices.map((x) => {
        const h = honored.find((y) => y.product_id === p.id && y.price_id === x.id);
        return { product_id: p.id, price_id: x.id, amount: h?.amount ?? x.amount, says: x.says, terms: h?.terms ?? x.terms, version: p.hash };
      }));
  }

  /** One hash for all product versions in force. Stored with every action. */
  versions(sessionId: string, nowMs: number): string {
    return sha256(this.registry.current(sessionId, 'products', nowMs).map((p) => [p.id, p.hash]));
  }

  /** Quotes that no longer match what is in force. A new version with the same price and terms is not a mismatch. */
  outdated(sessionId: string, subject: string, quotes: Quote[], nowMs: number): Quote[] {
    const now = this.list(sessionId, subject, nowMs);
    return quotes.filter((q) => !now.some((x) => x.product_id === q.product_id && x.price_id === q.price_id && x.amount === q.amount && x.terms === q.terms));
  }

  /** Amounts that were once a price and are not one any more. */
  superseded(sessionId: string, subject: string, nowMs: number): Set<number> {
    const now = new Set(this.list(sessionId, subject, nowMs).map((q) => q.amount));
    const rows = this.db
      .prepare("SELECT DISTINCT json_extract(p.value,'$.amount') amount FROM registry_version v, json_each(v.body,'$.prices') p WHERE v.session_id=? AND v.kind='products' AND v.effective_ms<=?")
      .all(sessionId, nowMs) as { amount: number }[];
    return new Set(rows.map((r) => r.amount).filter((a) => !now.has(a)));
  }
}
