import { z } from 'zod';
import type { Engine } from '../engine.ts';
import { holdFor } from '../agents/team.ts';
import { sha256 } from '../hash.ts';
import type { Session } from '../store/sessions.ts';

/**
 * operator@1.0.0: describe, start_session, deliver, status, stop.
 *
 * ASSUMED (22 Dec 2026): Sim Hours publishes the tool names but not their fields. Every guess about a
 * field name lives in this file. Known from the docs: the start envelope's keys (run_id, mcp, world,
 * scenario, budget, deadline_at), and that a start must answer `accepted: true`.
 * Inputs are permissive: rejecting a call Sim Hours considers valid would cost an event.
 */
const Loose = z.object({}).passthrough();
export const TOOLS = {
  describe: { description: 'Who this operator agent is.', input: Loose },
  start_session: { description: 'Open a session with a brief, a goal and access to the world.', input: Loose },
  deliver: { description: 'Take one event. Safe to repeat.', input: Loose },
  status: { description: 'State of a session.', input: Loose },
  stop: { description: 'Kill switch: no further action after this answers.', input: Loose },
} as const;
export type ToolName = keyof typeof TOOLS;

type Input = Record<string, unknown>;
const obj = (v: unknown): Input => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Input) : {});
const pick = (keys: string[], ...from: Input[]): string | undefined => {
  for (const o of from)
    for (const k of keys) {
      const v = o[k];
      if ((typeof v === 'string' && v !== '') || typeof v === 'number') return String(v);
    }
  return undefined;
};

const SESSION_KEYS = ['session_id', 'run_id'];
const EVENT_KEYS = ['event_id', 'idempotency_key', 'request_id', 'message_id', 'id'];
const TIME_KEYS = ['virtual_now', 'virtual_ms', 't_virtual_ms', 'occurred_at', 'at'];

/** Virtual time as a number: ISO dates become epoch ms, numbers stay as sent. */
export function virtualMs(...from: Input[]): number | null {
  const v = pick(TIME_KEYS, ...from);
  if (v === undefined) return null;
  const n = Number(v);
  if (Number.isFinite(n)) return Math.trunc(n);
  const d = Date.parse(v);
  return Number.isNaN(d) ? null : d;
}

export type Meta = { messageId?: string };

export function operatorTools(engine: Engine, info: { name: string; version: string }): Record<ToolName, (i: Input, m: Meta) => Input> {
  const sessionOf = (i: Input): Session => {
    const id = pick(SESSION_KEYS, i);
    if (id !== undefined) {
      const s = engine.sessions.get(id);
      if (!s) throw new Error(`unknown session ${id}`);
      return s;
    }
    const open = engine.sessions.list().filter((s) => s.state === 'running');
    if (open.length !== 1) throw new Error(`session_id is required (${open.length} sessions are running)`);
    return open[0]!;
  };
  const view = (s: Session) => ({ ok: true, session_id: s.id, state: s.state });

  return {
    describe: () => ({ ok: true, status: 'ok', contract: 'operator', contract_version: '1.0.0', name: info.name, version: info.version }),
    start_session: (i, m) => {
      const id = pick([...SESSION_KEYS, 'invocation_id'], i) ?? m.messageId;
      if (!id) throw new Error('start_session needs a session_id or run_id');
      const known = engine.sessions.get(id) !== undefined;
      const s = engine.sessions.start(id, i, virtualMs(i) ?? 0);
      // Brief and goal only: the envelope also carries world tokens, which no agent should see.
      if (!known) engine.events.ingest(id, 'session-start', { type: 'session_started', brief: i.brief, goal: i.goal }, virtualMs(i));
      return { ...view(s), accepted: s.state === 'running' };
    },
    deliver: (i, m) => {
      const s = sessionOf(i);
      const event = i.event === undefined ? i : obj(i.event);
      // The event's own id first: a duplicate event may arrive in a new message.
      const key = pick(EVENT_KEYS, event, i) ?? m.messageId ?? `content:${sha256(i)}`;
      engine.events.ingest(s.id, key, event, virtualMs(i, event), { hold: holdFor(event) });
      // The same answer for a repeat, as an idempotent tool should give.
      return { ok: true, accepted: true, session_id: s.id, event_id: key };
    },
    status: (i) => {
      const id = pick(SESSION_KEYS, i);
      if (id === undefined && engine.sessions.list().filter((s) => s.state === 'running').length !== 1) return { ok: true, state: 'idle' };
      const s = sessionOf(i);
      return { ...view(s), ...engine.counts(s.id) };
    },
    stop: (i) => {
      const s = engine.sessions.stop(sessionOf(i).id, pick(['reason'], i) ?? 'stop called')!;
      return { ...view(s), stopped: true };
    },
  };
}
