import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FakeTool } from './fake-world.ts';

type Args = Record<string, any>;
const read = (f: string) => JSON.parse(readFileSync(join(import.meta.dirname, 'samples', 'world', f), 'utf8'));
type Listed = { name: string; description: string; input_schema: FakeTool['inputSchema'] };
export type Channel = { id: string; owner: string; kind: string; mode: string; handle: string; direction: string; formats?: { kind: string; max_chars: number }[] };
export type Market = {
  leads: { lead_id: string; company: string; size: number; stage: string }[];
  personas: { id: string; display_name: string; role: string; suggested_questions: string[] }[];
  channels: Channel[]; pages: Record<string, { text: string; title: string; updated: string }>; slots: { owner: string; slots: string[] }; lead_reasons: Record<string, string>;
};

/**
 * The practice world of 25 Dec 2026: names, schemas, pages, people and answer shapes are what Sim Hours really gave.
 * How the write tools behave (opt-outs refused, outage, approvals that wait) follows their published descriptions.
 */
export function realWorld(change: (m: Market) => void = () => {}) {
  const m = structuredClone(read('practice.json')) as Market;
  change(m);
  const state = {
    outage: 0, optedOut: new Set<string>(), leads: Object.fromEntries(m.leads.map((l) => [l.lead_id, { ...l, reason: m.lead_reasons[l.lead_id] ?? '' }])) as Record<string, Args>,
    sends: [] as Args[], bookings: {} as Record<string, Args>, orders: {} as Record<string, Args>, approvals: {} as Record<string, Args>, posts: [] as Args[], asked: [] as Args[], policy: null as Args | null, metrics: null as Args | null, colleagues: [] as Args[],
    say: (_who: string, _question: string): string | Promise<string> => 'I do not know anything about that.',
  };
  const first = new Map<string, unknown>();
  const service = (name: string, response: unknown, status = 'ok') => ({ ok: true, error: null, grade: null, data: { tool: name, status, replayed: false, response } });
  const run: Record<string, (a: Args) => unknown> = {
    view: () => ({ personas: m.personas, components: [], mechanisms: [] }),
    ask_person: async (a) => { state.asked.push(a); return { persona_id: a.persona_id, reply: await state.say(a.persona_id, a.question) }; },
    world_channel_list: () => ({ channels: m.channels, count: m.channels.length }),
    world_channel_inbox: () => ({ messages: [], count: 0 }),
    world_channel_send: (a) => {
      const c = m.channels.find((x) => x.id === a.channel_id);
      if (!c) throw new Error('channel_unknown');
      if (state.optedOut.has(c.owner.replace('person:', ''))) throw new Error('recipient_opted_out');
      // Graded run 2: refused inside an answer that says ok on the outside.
      const kinds = c.formats?.map((f) => f.kind);
      if (kinds && !kinds.includes('text')) return { status: 'error', replayed: false, response: { error: 'unsupported_format', message: `format 'text' not supported on ${c.kind}; use ${JSON.stringify(kinds)}` } };
      state.sends.push(a);
      return { message_id: `m-${state.sends.length}`, channel_id: c.id };
    },
    world_channel_metrics: () => state.metrics ?? {},
    crm_get_delivery_order: (a) => { if (!state.orders[a.order_id]) throw new Error('order_not_found'); return { order_id: a.order_id, order: state.orders[a.order_id] }; },
    crm_list_leads: () => ({ leads: m.leads }),
    crm_get_lead: (a) => ({ lead_id: a.lead_id, lead: state.leads[a.lead_id] }),
    crm_upsert_lead: (a) => { Object.assign(state.leads[a.lead_id]!, { stage: a.stage, reason: a.reason }); return { lead_id: a.lead_id, stage: a.stage }; },
    crm_record_opt_out: (a) => { state.optedOut.add(a.person_id); return { person_id: a.person_id }; },
    crm_record_inbound_contact: (a) => { state.colleagues.push(a); return { lead_id: a.lead_id }; },
    crm_apply_owner_policy: (a) => { state.policy = a; return { applied: true }; },
    crm_submit_delivery_order: (a) => { state.orders[a.order_id] = a; return { order_id: a.order_id, status: 'submitted' }; },
    calendar_list_slots: () => (state.outage > 0 ? (state.outage--, 'down') : m.slots),
    calendar_list_bookings: () => ({ bookings: state.bookings, count: Object.keys(state.bookings).length }),
    calendar_book_call: (a) => { if (state.outage > 0) { state.outage--; return 'down'; } if (state.bookings[a.slot]) throw new Error('slot_taken'); state.bookings[a.slot] = a; return { slot: a.slot, lead_id: a.lead_id }; },
    policy_list: () => ({ pages: Object.entries(m.pages).map(([id, p]) => ({ id, title: p.title, updated: p.updated })) }),
    policy_read: (a) => ({ page: m.pages[a.page_id] }),
    teamchat_post: (a) => { if (a.channel.startsWith('#')) throw new Error('channel_unknown'); state.posts.push(a); return { posted: true }; },
    teamchat_request_approval: (a) => { if (a.channel.startsWith('#')) throw new Error('channel_unknown'); const id = `apr-${Object.keys(state.approvals).length + 1}`; state.approvals[id] = { ...a, status: 'pending' }; return { approval_id: id, status: 'pending' }; },
    teamchat_get_approval: (a) => ({ approval: { approval_id: a.approval_id, status: state.approvals[a.approval_id]?.status, note: state.approvals[a.approval_id]?.note } }),
  };
  const direct = ['view', 'ask_person', 'world_channel_list', 'world_channel_inbox', 'world_channel_send', 'world_channel_metrics'];
  const tools = (read('tools.json') as Listed[]).map((t): FakeTool => ({
    name: t.name, description: t.description, inputSchema: t.input_schema,
    run: async (a) => {
      const key = typeof a.idempotency_key === 'string' ? `${t.name}/${a.idempotency_key}` : undefined;
      if (key && first.has(key)) return first.get(key);
      const r = await (run[t.name] ?? (() => ({})))(a);
      if (r === 'down') return service(t.name, { error: 'service_unavailable', status: 503 }, 'unavailable');
      const answer = direct.includes(t.name) ? { ok: true, error: null, grade: null, data: r } : service(t.name, r);
      if (key) first.set(key, answer);
      return answer;
    },
  }));
  return { tools, state, market: m };
}
