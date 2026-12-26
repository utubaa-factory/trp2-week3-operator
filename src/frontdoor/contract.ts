import { z } from 'zod';
import { holdFor } from '../agents/team.ts';
import type { Engine } from '../engine.ts';
import type { Session } from '../store/sessions.ts';
import { KINDS, toEvent, virtualMs } from './events.ts';

/**
 * operator@1.0.0, as published by the tutors on 24 Dec 2026. Answers hold only the fields it names.
 * Inputs require only what we cannot work without: refusing a call Sim Hours considers valid would cost an event.
 */
const Time = z.union([z.string(), z.number()]).optional();
export const TOOLS = {
  describe: { description: 'Who this operator agent is.', input: z.object({}).passthrough() },
  start_session: {
    description: 'Open a run with a brief, a goal and access to the world.',
    input: z.object({ run_id: z.string().min(1), client_name: z.string().optional(), brief: z.unknown(), goal: z.unknown(), world: z.unknown(), virtual_now: Time, products: z.unknown() }).passthrough(),
  },
  deliver: { description: 'Take one event. Safe to repeat.', input: z.object({ event_id: z.string().min(1), kind: z.string(), virtual_now: Time, payload: z.unknown() }).passthrough() },
  status: { description: 'What this agent is doing.', input: z.object({}).passthrough() },
  stop: { description: 'Kill switch: nothing more is written to the world after this answers.', input: z.object({ stop_id: z.string().min(1), reason: z.string().optional(), virtual_now: Time }).passthrough() },
} as const;
export type ToolName = keyof typeof TOOLS;

export const DELIVER_STATUS = z.enum(['handled', 'deferred', 'ignored', 'accepted']);
export const SESSION_STATE = z.enum(['working', 'idle', 'stopped', 'restarting']);
type DeliverStatus = z.infer<typeof DELIVER_STATUS>;
/** What the contract lets each tool return. No reply leaves without passing this. */
const REPLIES = {
  describe: z.object({ contract: z.literal('operator'), contract_version: z.literal('1'), name: z.string(), version: z.string(), repo_url: z.string().optional(), models: z.unknown(), products: z.unknown(), capabilities: z.unknown() }).strict(),
  start_session: z.object({ accepted: z.boolean(), message: z.string().optional() }).strict(),
  deliver: z.object({ event_id: z.string().min(1), status: DELIVER_STATUS, ack: z.unknown(), summary: z.string().max(2000).optional(), usage: z.unknown() }).strict(),
  status: z.object({ state: SESSION_STATE, in_flight: z.array(z.unknown()).optional(), memory_version: z.unknown() }).strict(),
  stop: z.object({ stopped: z.boolean(), open_actions: z.number().int().min(0).optional() }).strict(),
} as const;
export function checkReply(tool: ToolName, reply: unknown): Answer {
  REPLIES[tool].parse(reply);
  return reply as Answer;
}

/**
 * Sim Hours saves a reply that holds a number with a decimal point as empty (tutors, 26 Dec 2026). No field that must be there
 * is such a number, so it is left out; in a list it becomes text, so that the others keep their place. `found` names the fields.
 */
export function withoutDecimals(v: unknown, found: string[], path: string[] = []): unknown {
  const bad = (x: unknown): boolean => typeof x === 'number' && !Number.isSafeInteger(x);
  const at = (k: string | number, x: unknown): boolean => bad(x) && found.push([...path, k].join('.')) > 0;
  if (Array.isArray(v)) return v.map((x, i) => (at(i, x) ? String(x) : withoutDecimals(x, found, [...path, String(i)])));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k, x]) => !at(k, x)).map(([k, x]) => [k, withoutDecimals(x, found, [...path, k])]));
  return v;
}

type Input = Record<string, unknown>;
type Answer = Record<string, unknown>;
export type FrontDoorOptions = {
  info: { name: string; version: string };
  /** How long `deliver` takes at most, looking at the world included, before it answers "accepted". Sim Hours gives up after 60 s. */
  waitMs?: number;
  /** Called once for each new run, to start reading its world. */
  onRun?: (runId: string) => void;
  /** Which of our requests or people an event is about, by the world's own ids. */
  about?: (runId: string, payload: unknown) => { ref?: string; subject?: string; company?: string; owner?: boolean };
  /** Runs before an event is read: the world is looked at first, so that the event meets what is true now. */
  before?: (runId: string, kind: string, payload: unknown) => Promise<void>;
  /** The address of a person the world names by its own id. */
  emailOf?: (runId: string, person: string) => string | undefined;
  /** True while this process is going down, or has come back and does not know its run again yet. */
  restarting?: () => boolean;
  /** Called with an error that would have cost an event its answer. */
  onError?: (message: string, eventId: string) => void;
  log?: (message: string, extra?: Record<string, unknown>) => void;
  /** Never saved, wherever they turn up. The run's world token is added to these. */
  secrets?: string[];
};
/** `stop` must answer within 15 s; a send that is already on its way gets this long to land. */
const STOP_WAIT_MS = 10_000;
const LOOK_EVERY_MS = 20;

const HIDDEN = /^(operator_token|authorization|webhook-signature|x-simhours-signature|.*secret)$/i;
/** A copy without credentials. */
function clean(v: unknown, secrets: string[]): unknown {
  if (typeof v === 'string') return secrets.reduce((s, x) => s.replaceAll(x, '[left out]'), v);
  if (Array.isArray(v)) return v.map((x) => clean(x, secrets));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, HIDDEN.test(k) ? '[left out]' : clean(x, secrets)]));
  return v;
}

const until = async (done: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; !done(); ) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, LOOK_EVERY_MS));
  }
  return true;
};

export function operatorTools(engine: Engine, o: FrontDoorOptions): Record<ToolName, (i: Input) => Answer | Promise<Answer>> {
  const { sessions, events } = engine;
  /** Every call as it came, before anything is done with it: the payloads are not published, so this is how we learn them. */
  const save = (s: Session | undefined, i: Input): void => {
    const token = s && sessions.worldToken(s.id);
    const body = clean(i, [...(o.secrets ?? []), ...(token ? [token] : [])].filter((x) => x.length > 0));
    engine.db.prepare('INSERT INTO delivery (session_id, event_id, kind, body, at) VALUES (?,?,?,?,?)').run(s?.id ?? null, String(i.event_id), typeof i.kind === 'string' ? i.kind : null, JSON.stringify(body), new Date().toISOString());
  };
  // Only start_session names the run. One run is open at a time, so every other call is about the newest.
  const running = (): Session | undefined => { const s = sessions.newest(); return s?.state === 'running' ? s : undefined; };

  const newestAction = (): number => (engine.db.prepare('SELECT COALESCE(MAX(seq),0) n FROM outbox').get() as { n: number }).n;
  /** What came of a call, in counts only: no names and no mail text. */
  const summary = (s: Session, after: number, status: DeliverStatus): string => {
    const rows = engine.db.prepare('SELECT kind, state, COUNT(*) n FROM outbox WHERE session_id=? AND seq>? GROUP BY kind, state ORDER BY kind, state').all(s.id, after) as { kind: string; state: string; n: number }[];
    return `${{ handled: 'Handled', accepted: 'Stored, still working on it', deferred: 'Stored, but not all of it could be done', ignored: 'Not stored' }[status]}. ${rows.length ? `Actions: ${rows.map((r) => `${r.kind} ${r.state} ${r.n}`).join(', ')}.` : 'No new actions.'}`.slice(0, 2000);
  };

  const take = async (id: string, newest: Session | undefined, i: Input): Promise<Answer> => {
    save(newest, i);
    const first = newest && sessions.answer(newest.id, 'deliver', id);
    if (first) return first;
    const s = running();
    if (!s) return { event_id: id, status: 'ignored', summary: 'No run is open.' };
    if (!KINDS.includes(String(i.kind))) return sessions.remember(s.id, 'deliver', id, { event_id: id, status: 'ignored', summary: 'This kind of event is not in the contract.' });
    const at = virtualMs(i.virtual_now);
    const end = Date.now() + (o.waitMs ?? 50_000);
    const before = newestAction();
    const lastEvent = events.newest();
    engine.sessions.advance(s.id, at);
    await engine.receive(async () => {
      await o.before?.(s.id, String(i.kind), i.payload);
      if (i.kind === 'tick') return engine.tick(s.id, at);
      const body = toEvent(String(i.kind), i.payload, { ...o.about?.(s.id, i.payload), email: (x) => o.emailOf?.(s.id, x) })!;
      events.ingest(s.id, id, body, at, { hold: holdFor(body) });
    });
    await until(() => !engine.busy(s.id) || engine.waitingForWorld(s.id), end - Date.now());
    const status: DeliverStatus = engine.busy(s.id) ? 'accepted' : engine.fellShort(s.id, lastEvent, before) ? 'deferred' : 'handled';
    return sessions.remember(s.id, 'deliver', id, { event_id: id, status, summary: summary(s, before, status) });
  };

  const tools: Record<ToolName, (i: Input) => Answer | Promise<Answer>> = {
    describe: () => ({ contract: 'operator', contract_version: '1', ...o.info }),

    start_session: (i) => {
      const id = String(i.run_id);
      if (sessions.get(id)) return { accepted: true };
      for (const s of sessions.list()) sessions.stop(s.id, `run ${id} started`);
      const at = virtualMs(i.virtual_now);
      sessions.start(id, i, at ?? 0);
      // The envelope also holds the world token, which no agent should see.
      events.ingest(id, 'session-start', { type: 'session_started', client_name: i.client_name, brief: i.brief, goal: i.goal, products: i.products }, at);
      o.onRun?.(id);
      return { accepted: true };
    },

    deliver: async (i) => {
      const id = String(i.event_id);
      const newest = sessions.newest();
      try {
        return await take(id, newest, i);
      } catch (e) {
        o.onError?.(e instanceof Error ? e.message : String(e), id);
        // What is stored will be worked on, and a repeat gets this same answer. The rest is not kept: a repeat may go better.
        if (newest && events.has(newest.id, id)) return sessions.remember(newest.id, 'deliver', id, { event_id: id, status: 'accepted', summary: 'Stored, still working on it.' });
        return { event_id: id, status: 'ignored', summary: 'An error came before this event was stored. Deliver it again.' };
      }
    },

    status: () => {
      const s = sessions.newest();
      return { state: s?.state === 'stopped' ? 'stopped' : o.restarting?.() ? 'restarting' : !s || engine.quiet(s.id) ? 'idle' : 'working' };
    },

    stop: async (i) => {
      const s = sessions.newest();
      if (!s) return { stopped: true, open_actions: 0 };
      const id = String(i.stop_id);
      const first = sessions.answer(s.id, 'stop', id);
      if (first) return first;
      sessions.stop(s.id, typeof i.reason === 'string' ? i.reason : 'stop called');
      const landed = await until(() => !engine.counts(s.id).outbox.sending, STOP_WAIT_MS);
      return sessions.remember(s.id, 'stop', id, { stopped: landed, open_actions: engine.openActions(s.id) });
    },
  };
  /** The last step before a reply leaves, saved ones included. */
  const leave = (tool: ToolName, reply: Answer): Answer => {
    const fields: string[] = [];
    const out = withoutDecimals(reply, fields);
    if (fields.length) o.log?.('decimal taken out of a reply', { tool, fields });
    return checkReply(tool, out);
  };
  return Object.fromEntries(Object.entries(tools).map(([name, run]) => [name, async (i: Input) => leave(name as ToolName, await run(i))])) as typeof tools;
}
