import { sha256 } from '../hash.ts';
import type { Registry } from '../registry/registry.ts';
import type { Template } from '../registry/schemas.ts';
import type { Db } from '../store/db.ts';
import type { Action } from './gate.ts';
import { plain } from './text.ts';

export type Person = { name: string; company: string | null };
export type ListedTemplate = Template & { state: 'approved' | 'waiting' | 'declined' };

/** The words decide the id, so changed words are a new template that needs its own yes. */
export const templateId = (t: Omit<Template, 'id'>): string => `${t.purpose}-${sha256([t.purpose, t.subject, t.body, t.product_id ?? null, t.claims]).slice(0, 8)}`;

/** Fills in what differs per person. Null when we do not know a value: a mail with a hole in it is not sent. Prices stay as placeholders. */
export function fill(text: string, p: Person): string | null {
  let missing = false;
  const out = text.replace(/\{\{\s*(name|company)\s*\}\}/g, (_m, slot: 'name' | 'company') => {
    const v = p[slot]?.replace(/[{}\r\n]+/g, ' ').trim();
    if (!v) missing = true;
    return v ?? '';
  });
  return missing ? null : out;
}

/** What ties a wording to one person: their name, their company, or a number we only know from them. Null when it fits anyone. */
export function personal(text: string, p: Person & { known: string[] }, offer: string): string | null {
  const t = plain(text);
  const has = (w: string, after = '') => new RegExp(`(?<![\\p{L}\\d])${w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\d])${after}`, 'u').test(t);
  // A first name can also be a word ("Will"), so on its own it counts only where a name is used to address someone.
  const names = p.name.split(/\s+/).filter((w) => w.length > 1);
  if (has(p.name) || names.some((n) => has(n, '\\s*[,!:]') || new RegExp(`\\b(?:Hi|Hello|Dear|Hey) ${n}\\b`).test(t))) return 'their name; write {{name}}';
  const company = p.company?.split(/[\s-]+/)[0] ?? '';
  if (p.company && (has(p.company) || (company.length > 3 && has(company)))) return 'their company; write {{company}}';
  const numbers = (s: string): string[] => plain(s).match(/\d[\d,.]*\d/g) ?? [];
  const theirs = numbers(p.known.join('\n')).filter((n) => !numbers(offer).includes(n));
  const n = numbers(t).find((x) => theirs.includes(x));
  return n ? `"${n}", which is only true of them` : null;
}

/** Wordings for people who have not written to us. Approved ones live in the registry; the rest are requests in the outbox. */
export class Templates {
  constructor(private readonly db: Db, private readonly registry: Registry) {}

  list(sessionId: string, nowMs: number): ListedTemplate[] {
    const approved = this.registry.current(sessionId, 'templates', nowMs).map((t) => ({ ...t.body, state: 'approved' as const }));
    const asked = this.db.prepare("SELECT state, json_extract(action,'$.payload.template') t FROM outbox WHERE session_id=? AND kind='approve_template' AND state<>'blocked' ORDER BY seq").all(sessionId) as { state: string; t: string }[];
    return [
      ...approved,
      ...asked.map((r) => ({ ...(JSON.parse(r.t) as Template), state: r.state === 'declined' ? ('declined' as const) : ('waiting' as const) })).filter((t) => !approved.some((a) => a.id === t.id)),
    ];
  }

  /** True only if the mail is an approved template, word for word, for this person. */
  covers(sessionId: string, a: Action, nowMs: number): boolean {
    if (a.template_id === undefined) return false;
    const t = this.registry.current(sessionId, 'templates', nowMs).find((x) => x.id === a.template_id)?.body;
    const p = this.db.prepare('SELECT name, company FROM prospect WHERE session_id=? AND id=?').get(sessionId, a.subject) as Person | undefined;
    return t !== undefined && p !== undefined && a.draft === fill(t.body, p) && a.payload.subject === fill(t.subject, p);
  }
}
