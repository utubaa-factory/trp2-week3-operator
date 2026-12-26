import { objectsIn, str } from './answers.ts';

type Json = Record<string, unknown>;
export type Lead = { id: string; company: string | null; size: number | null; stage: string | null; notes: string | null };
export type Contact = { person_id: string; name: string; role: string | null; company: string | null; lead_id: string | null; channel_id: string | null; handle: string | null; ours: boolean; questions: string[] };
export type Channel = { id: string; owner: string; kind: string; mode: string; handle: string; /** The longest text it takes, 0 if it takes none; not there if the world does not say. */ text?: number };

const same = (a: string | null | undefined, b: string | null | undefined): boolean => !!a && !!b && a.trim().toLowerCase() === b.trim().toLowerCase();

export const leadsIn = (v: unknown): Lead[] =>
  objectsIn(v, (o) => str(o.lead_id) !== undefined && str(o.company) !== undefined).map((o) => ({ id: str(o.lead_id)!, company: str(o.company)!, size: typeof o.size === 'number' ? o.size : null, stage: str(o.stage) ?? null, notes: str(o.reason) ?? null }));

export const channelsIn = (v: unknown): Channel[] =>
  objectsIn(v, (o) => str(o.id) !== undefined && str(o.owner) !== undefined && str(o.kind) !== undefined).map((o) => ({ id: str(o.id)!, owner: str(o.owner)!, kind: str(o.kind)!, mode: str(o.mode) ?? '', handle: str(o.handle) ?? '', ...(Array.isArray(o.formats) ? { text: longestText(o.formats) } : {}) }));
function longestText(formats: unknown[]): number {
  const f = (formats as (Json | null)[]).find((x) => x?.kind === 'text');
  return f ? (typeof f.max_chars === 'number' ? f.max_chars : Infinity) : 0;
}

const mailFirst = (list: Channel[]): Channel | undefined => list.find((c) => /mail/i.test(c.kind)) ?? list.find((c) => c.mode === 'direct');
/** Where one person can be reached; for someone without a channel of their own, the address we write from. */
export const channelOf = (channels: Channel[], person: string): Channel | undefined => mailFirst(channels.filter((c) => c.owner === `person:${person}`));
export const ourMailChannel = (channels: Channel[]): Channel | undefined => channels.find((c) => !c.owner.startsWith('person:') && c.mode === 'direct' && /mail/i.test(c.kind));
/** What each channel has cost and brought so far, in cents. */
export type Money = Record<string, { spent: number; earned: number }>;
export function moneyIn(v: unknown): Money {
  const by = objectsIn(v, (o) => typeof o.by_channel === 'object' && o.by_channel !== null)[0]?.by_channel as Record<string, Json> | undefined;
  return Object.fromEntries(Object.entries(by ?? {}).map(([id, c]) => [id, { spent: Number(c.spend_cents) || 0, earned: Number(c.revenue_cents) || 0 }]));
}
/** Where the owner speaks to everyone in words: a channel that earns first, never one that costs more than it brings. */
export function ourPostChannel(channels: Channel[], money: Money = {}, length = 1): Channel | undefined {
  const gain = (c: Channel): number => (money[c.id]?.earned ?? 0) - (money[c.id]?.spent ?? 0);
  return channels.filter((c) => !c.owner.startsWith('person:') && c.mode === 'broadcast' && /^media\b|post/i.test(c.kind) && (c.text ?? Infinity) >= length && gain(c) >= 0).sort((a, b) => gain(b) - gain(a))[0];
}
/** The chat the owner's side reads: the one for approvals if it says so. */
export function teamChannel(channels: Channel[], ours: string[]): string | null {
  const chats = channels.filter((c) => /slack|chat|teams/i.test(c.kind) && c.handle && (!c.owner.startsWith('person:') || ours.includes(c.owner.slice('person:'.length))));
  const c = chats.find((x) => /approv/i.test(x.handle)) ?? chats[0];
  return c ? c.handle.replace(/^#/, '') : null;
}

/** "Owen Brooks · CTO, Solis Analytics" */
function introduced(display: string): { name: string; title: string | null; company: string | null } {
  const [name, about] = display.split(/\s+[·|–—-]\s+/, 2);
  const cut = about?.indexOf(', ') ?? -1;
  return { name: name!.trim(), title: (cut < 0 ? about : about!.slice(0, cut))?.trim() ?? null, company: cut < 0 ? null : about!.slice(cut + 2).trim() };
}

/** Who is who. Ours are the owner, their colleagues, and people the owner's pages name; everyone at a lead's company is a prospect. */
export function contactsIn(directory: unknown, channels: Channel[], leads: Lead[], pages: string): Contact[] {
  const people = objectsIn(directory, (o) => str(o.id) !== undefined && str(o.display_name) !== undefined).map((o: Json) => ({
    id: str(o.id)!, role: str(o.role) ?? '', ...introduced(str(o.display_name)!), questions: (Array.isArray(o.suggested_questions) ? o.suggested_questions : []).filter((q): q is string => str(q) !== undefined),
  }));
  const home = people.find((p) => p.role.toLowerCase() === 'owner')?.company;
  return people.map((p) => {
    const lead = leads.find((l) => same(l.company, p.company));
    const outside = lead !== undefined || /prospect|contractor|customer/i.test(p.role);
    const ch = channelOf(channels, p.id);
    return {
      person_id: p.id, name: p.name, role: p.title ?? (p.role || null), company: p.company, lead_id: lead?.id ?? null, channel_id: ch?.id ?? null, handle: ch?.handle || null, questions: p.questions,
      ours: !outside && (/^owner\b/i.test(p.role) || same(p.company, home) || new RegExp(`(?<![\\w-])${p.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(pages)),
    };
  });
}
/** Whoever decides: the one whose role is owner. */
export const ownerIn = (directory: unknown): string | undefined => str(objectsIn(directory, (o) => str(o.id) !== undefined && String(o.role).toLowerCase() === 'owner')[0]?.id);
