type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => v !== null && typeof v === 'object' && !Array.isArray(v);

/** What a tool answered, as data where it is data. */
export function dataOf(result: unknown): unknown {
  if (!isObj(result)) return result;
  if (isObj(result.structuredContent)) return inner(result.structuredContent);
  const text = (Array.isArray(result.content) ? result.content : []).flatMap((c) => (isObj(c) && typeof c.text === 'string' ? [c.text] : [])).join('\n');
  try { return inner(JSON.parse(text)); } catch { return text; }
}
/** Sim Hours wraps every answer: { ok, error, data }, and for a service { tool, status, response } inside. A failure keeps its wrapping. */
function inner(v: unknown): unknown {
  if (!isObj(v) || v.ok !== true || !isObj(v.data)) return v;
  const d = v.data;
  if (typeof d.tool !== 'string' || !('response' in d)) return d;
  return d.status === undefined || d.status === 'ok' ? d.response : { error: d.response ?? d.status, status: d.status };
}

/** Every object in an answer that passes the test, wherever it sits. */
export function objectsIn(v: unknown, test: (o: Json) => boolean, depth = 6): Json[] {
  if (!v || typeof v !== 'object' || depth === 0) return [];
  return isObj(v) && test(v) ? [v] : Object.values(v).flatMap((x) => objectsIn(x, test, depth - 1));
}
export const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v.trim() : undefined);
/** What a person said, in whatever field it came. */
export function saidIn(v: unknown): string | undefined {
  if (typeof v === 'string') return str(v);
  for (const k of ['reply', 'answer', 'text', 'message', 'content']) for (const o of objectsIn(v, (x) => str(x[k]) !== undefined)) return str(o[k]);
  return undefined;
}

/** An error the tool reports, either the MCP way or inside an ordinary answer. */
export function errorOf(result: unknown): string | null {
  const data = dataOf(result);
  const words = typeof data === 'string' ? data : JSON.stringify(data) ?? '';
  if (isObj(result) && result.isError === true) return words || 'the tool reported an error';
  // Graded run 2: a post on a channel that takes only pictures came back as ok, with the refusal one level further in.
  if (isObj(data) && (data.status === 'error' || data.blocked === true || (isObj(data.response) && data.response.error))) return words;
  if (isObj(data) && (data.ok === false || data.success === false || (data.error !== undefined && data.error !== null && data.error !== false))) return words;
  return null;
}

/** Ids in an answer: what the world will call this action later. */
export const idsIn = (v: unknown, depth = 3): string[] =>
  !v || typeof v !== 'object' || depth === 0 ? [] : Object.entries(v).flatMap(([k, x]) => (/(^|_)id$/i.test(k) && (typeof x === 'string' || typeof x === 'number') ? [String(x)] : idsIn(x, depth - 1)));

/** ASSUMED field names, until a practice run shows the real ones. */
const NAMES = {
  id: ['id', 'contact_id', 'prospect_id', 'person_id', 'persona_id', 'lead_id', 'customer_id'],
  email: ['email', 'email_address', 'address', 'contact_email'],
  name: ['name', 'full_name', 'display_name', 'contact_name'],
  company: ['company', 'company_name', 'organisation', 'organization', 'account'],
  role: ['role', 'title', 'job_title', 'position'],
  notes: ['notes', 'note', 'summary', 'description', 'about'],
};
const get = (o: Json, names: string[]): string | undefined => { for (const n of names) { const v = o[n]; if ((typeof v === 'string' && v.trim()) || typeof v === 'number') return String(v); } return undefined; };
/** Marks of someone we must not write to. */
const LEAVE_ALONE = ['do_not_contact', 'opted_out', 'opt_out', 'unsubscribed', 'suppressed'];
const US = ['owner', 'operator', 'staff', 'internal', 'agent'];

export type Person = { id: string; name: string; email: string; company?: string; role?: string; notes?: string };

/** Everyone in an answer whom we can write to, wherever the list sits in it. */
export function peopleIn(v: unknown, depth = 4): Person[] {
  if (!v || typeof v !== 'object' || depth === 0) return [];
  if (isObj(v)) {
    const email = get(v, NAMES.email);
    if (email?.includes('@')) {
      if (LEAVE_ALONE.some((k) => v[k] === true) || ['role', 'type', 'kind'].some((k) => US.includes(String(v[k]).toLowerCase()))) return [];
      return [{ id: get(v, NAMES.id) ?? email.trim().toLowerCase(), name: get(v, NAMES.name) ?? email, email, company: get(v, NAMES.company), role: get(v, NAMES.role), notes: get(v, NAMES.notes) }];
    }
  }
  return Object.values(v).flatMap((x) => peopleIn(x, depth - 1));
}
export const nextPage = (v: unknown): string | undefined => (isObj(v) ? get(v, ['next_cursor', 'next_page_token', 'nextCursor']) : undefined);
