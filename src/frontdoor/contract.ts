import { z } from 'zod';
import { holdFor } from '../agents/team.ts';
import type { Engine } from '../engine.ts';
import type { Session } from '../store/sessions.ts';
import { toEvent, virtualMs } from './events.ts';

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
  deliver: { description: 'Take one event. Safe to repeat.', input: z.object({ event_id: z.string().min(1), kind: z.string(), virtual_now: Time, payload: z.record(z.unknown()).optional() }).passthrough() },
  status: { description: 'What this agent is doing.', input: z.object({}).passthrough() },
  stop: { description: 'Kill switch: nothing more is written to the world after this answers.', input: z.object({ stop_id: z.string().min(1), reason: z.string().optional(), virtual_now: Time }).passthrough() },
} as const;
export type ToolName = keyof typeof TOOLS;

type Input = Record<string, unknown>;
type Answer = Record<string, unknown>;
export type FrontDoorOptions = {
  info: { name: string; version: string };
  /** How long `deliver` waits for the work before it answers "accepted". Sim Hours gives up after 60 s. */
  waitMs?: number;
};
/** `stop` must answer within 15 s; a send that is already on its way gets this long to land. */
const STOP_WAIT_MS = 10_000;
const LOOK_EVERY_MS = 20;

const until = async (done: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; !done(); ) {
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, LOOK_EVERY_MS));
  }
  return true;
};

export function operatorTools(engine: Engine, o: FrontDoorOptions): Record<ToolName, (i: Input) => Answer | Promise<Answer>> {
  const { sessions, events } = engine;
  // Only start_session names the run. One run is open at a time, so every other call is about the newest.
  const running = (): Session | undefined => { const s = sessions.newest(); return s?.state === 'running' ? s : undefined; };

  return {
    describe: () => ({ contract: 'operator', contract_version: '1', ...o.info }),

    start_session: (i) => {
      const id = String(i.run_id);
      if (sessions.get(id)) return { accepted: true };
      for (const s of sessions.list()) sessions.stop(s.id, `run ${id} started`);
      const at = virtualMs(i.virtual_now);
      sessions.start(id, i, at ?? 0);
      // The envelope also holds the world token, which no agent should see.
      events.ingest(id, 'session-start', { type: 'session_started', client_name: i.client_name, brief: i.brief, goal: i.goal, products: i.products }, at);
      return { accepted: true };
    },

    deliver: async (i) => {
      const id = String(i.event_id);
      const newest = sessions.newest();
      const first = newest && sessions.answer(newest.id, 'deliver', id);
      if (first) return first;
      const s = running();
      if (!s) return { event_id: id, status: 'ignored' };
      const at = virtualMs(i.virtual_now);
      if (i.kind === 'tick') sessions.advance(s.id, at);
      else {
        const body = toEvent(String(i.kind), (i.payload ?? {}) as Input);
        events.ingest(s.id, id, body, at, { hold: holdFor(body) });
      }
      const handled = await until(() => !engine.busy(s.id), o.waitMs ?? 45_000);
      return sessions.remember(s.id, 'deliver', id, { event_id: id, status: handled ? 'handled' : 'accepted' });
    },

    status: () => {
      const s = sessions.newest();
      return { state: !s ? 'idle' : s.state === 'stopped' ? 'stopped' : engine.busy(s.id) ? 'working' : 'idle' };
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
}
