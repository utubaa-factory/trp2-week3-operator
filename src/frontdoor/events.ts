type Input = Record<string, unknown>;

/** Virtual time as a number: ISO dates become epoch ms, numbers stay as sent. */
export function virtualMs(v: unknown): number | null {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const n = Number(v);
  if (v !== '' && Number.isFinite(n)) return Math.trunc(n);
  const d = Date.parse(String(v));
  return Number.isNaN(d) ? null : d;
}

/**
 * The contract names the kinds of event but not what their payloads hold. Mail, owner changes and ticks were seen in the
 * practice run of 25 Dec 2026 (test/samples/*.real.json); the rest is still a guess. Every payload's field names are in this file. What we cannot read is not guessed at: it goes to the lead agent whole, and mails wait for it.
 */
export const KINDS = ['tick', 'mail.received', 'approval.decided', 'owner.changed', 'call.updated', 'delivery.updated', 'chat.message'];
const NAMES = {
  from: ['from', 'sender', 'from_email', 'from_address'],
  text: ['body', 'text', 'message', 'content'],
  ref: ['approval_id', 'request_id', 'ref', 'id'],
  decision: ['decision', 'approved', 'approve', 'status', 'outcome'],
  comment: ['comment', 'reason', 'note'],
  change: ['text', 'message', 'change', 'body', 'summary', 'new_rule', 'rule'],
  prospect: ['from_person', 'prospect_id', 'customer_id', 'contact_id', 'person_id'],
} as const;
export const YES = ['true', 'yes', 'approve', 'approved', 'accepted', 'granted'];
export const NO = ['false', 'no', 'decline', 'declined', 'refuse', 'refused', 'reject', 'rejected', 'denied'];

const word = (p: Input, names: readonly string[]): string | undefined => {
  for (const n of names) {
    const v = p[n];
    if ((typeof v === 'string' && v.trim() !== '') || typeof v === 'number' || typeof v === 'boolean') return String(v);
  }
  return undefined;
};
/** "Hana Okafor <hana@x.test>", or { email }, or the address itself. */
const address = (p: Input): string | undefined => {
  for (const n of NAMES.from) {
    const v = p[n];
    const s = v && typeof v === 'object' ? word(v as Input, ['email', 'address']) : typeof v === 'string' ? v : undefined;
    if (s?.trim()) return /<([^<>\s]+)>\s*$/.exec(s)?.[1] ?? s.trim();
  }
  return undefined;
};

/** What we already know: which request or person the ids in the payload belong to, and the address of a person's id. */
export type Known = { ref?: string; subject?: string; company?: string; /** The one who sent it is the owner, by the world's own list of people. */ owner?: boolean; email?: (id: string) => string | undefined };

/** One delivered event as the team knows it, or null if there is nothing to do about it. Undefined fields are dropped when it is stored. */
export function toEvent(kind: string, raw: unknown, known: Known = {}): Input | null {
  if (kind === 'tick' || !KINDS.includes(kind)) return null;
  const payload = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Input;
  const unknown = { type: kind, payload: raw ?? {} };
  switch (kind) {
    case 'mail.received': {
      const who = address(payload) ?? word(payload, NAMES.prospect);
      // A person the world names but gives no address for is still someone we can answer.
      const from = who?.includes('@') ? who : who && (known.email?.(who) ?? word(payload, ['from_person']));
      return from ? { type: 'mail_received', from, company: known.company, subject: word(payload, ['subject']), body: word(payload, NAMES.text) } : unknown;
    }
    case 'approval.decided': {
      const ref = known.ref ?? word(payload, NAMES.ref);
      const said = word(payload, NAMES.decision)?.trim().toLowerCase() ?? '';
      if (!ref || !(YES.includes(said) || NO.includes(said))) return unknown;
      return { type: 'owner_decision', ref, approve: YES.includes(said), comment: word(payload, NAMES.comment) };
    }
    case 'owner.changed':
      return { type: 'owner_message', text: word(payload, NAMES.change) ?? JSON.stringify(raw ?? {}), ...settings(payload) };
    case 'chat.message': {
      // Only the owner instructs us. What anyone else writes is read, but changes nothing.
      const text = word(payload, NAMES.text);
      return known.owner && text ? { type: 'owner_message', text } : unknown;
    }
    case 'delivery.updated': {
      const prospect_id = word(payload, NAMES.prospect) ?? known.subject;
      const status = word(payload, ['status', 'state']);
      return prospect_id && status ? { type: 'order_status', prospect_id, status, note: word(payload, NAMES.comment) } : unknown;
    }
    default:
      return unknown;
  }
}

/** What an owner change states as data, not in words: "new_pilot_price_cents": 450000 is the pilot's new price, in dollars here. What it was before is no news. */
function settings(p: Input): Input {
  const prices = Object.entries(p).flatMap(([k, v]) => {
    const m = /^(?:new_)?(.*?)_?price(_cents)?$/.exec(k);
    return m && !/^(?:old|previous|prior|former|last)\b/.test(m[1]!.replaceAll('_', ' ')) && typeof v === 'number' && v > 0 ? [{ words: m[1]!.replaceAll('_', ' ').trim(), amount: m[2] ? v / 100 : v }] : [];
  });
  const size = Object.entries(p).find(([k, v]) => /company_size/.test(k) && typeof v === 'number')?.[1];
  return prices.length || size !== undefined ? { product_id: word(p, ['product_id']), prices, min_size: size } : {};
}
