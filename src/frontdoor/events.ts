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
 * ASSUMED: the contract names the kinds of event but not what their payloads hold. Every guess about a payload's field
 * names is in this file. What we cannot read is not guessed at: it goes to the lead agent whole, and mails wait for it.
 */
export const KINDS = ['tick', 'mail.received', 'approval.decided', 'owner.changed', 'call.updated', 'delivery.updated'];
const NAMES = {
  from: ['from', 'sender', 'from_email', 'from_address'],
  text: ['body', 'text', 'message', 'content'],
  ref: ['approval_id', 'request_id', 'ref', 'id'],
  decision: ['decision', 'approved', 'approve', 'status', 'outcome'],
  comment: ['comment', 'reason', 'note'],
  change: ['text', 'message', 'change', 'body', 'summary'],
  prospect: ['prospect_id', 'customer_id', 'contact_id', 'person_id'],
} as const;
const YES = ['true', 'yes', 'approve', 'approved', 'accepted', 'granted'];
const NO = ['false', 'no', 'decline', 'declined', 'refuse', 'refused', 'reject', 'rejected', 'denied'];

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
export type Known = { ref?: string; subject?: string; email?: (id: string) => string | undefined };

/** One delivered event as the team knows it, or null if there is nothing to do about it. Undefined fields are dropped when it is stored. */
export function toEvent(kind: string, raw: unknown, known: Known = {}): Input | null {
  if (kind === 'tick' || !KINDS.includes(kind)) return null;
  const payload = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Input;
  const unknown = { type: kind, payload: raw ?? {} };
  switch (kind) {
    case 'mail.received': {
      const who = address(payload) ?? word(payload, NAMES.prospect);
      const from = who?.includes('@') ? who : who && known.email?.(who);
      return from ? { type: 'mail_received', from, subject: word(payload, ['subject']), body: word(payload, NAMES.text) } : unknown;
    }
    case 'approval.decided': {
      const ref = known.ref ?? word(payload, NAMES.ref);
      const said = word(payload, NAMES.decision)?.trim().toLowerCase() ?? '';
      if (!ref || !(YES.includes(said) || NO.includes(said))) return unknown;
      return { type: 'owner_decision', ref, approve: YES.includes(said), comment: word(payload, NAMES.comment) };
    }
    case 'owner.changed':
      return { type: 'owner_message', text: word(payload, NAMES.change) ?? JSON.stringify(raw ?? {}) };
    case 'delivery.updated': {
      const prospect_id = word(payload, NAMES.prospect) ?? known.subject;
      const status = word(payload, ['status', 'state']);
      return prospect_id && status ? { type: 'order_status', prospect_id, status, note: word(payload, NAMES.comment) } : unknown;
    }
    default:
      return unknown;
  }
}
