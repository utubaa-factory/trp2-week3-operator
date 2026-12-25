import type { ModelMessage } from 'ai';
import type { z } from 'zod';
import { Deferred } from '../engine.ts';
import type { Models } from '../registry/schemas.ts';
import type { Db } from '../store/db.ts';
import { portable } from './history.ts';

export type ToolSpec = { name: string; description: string; input: z.ZodTypeAny };
export type ModelRequest = { agent: string; system: string; messages: ModelMessage[]; tools: ToolSpec[]; maxOutputTokens: number; /** Models that already answered this badly: asked last. */ avoid?: string[] };
export type ToolCall = { id: string; name: string; input: unknown };
export type ModelReply = { model: string; text: string; toolCalls: ToolCall[]; messages: ModelMessage[]; inputTokens: number; outputTokens: number; listUsd: number; /** Set when nothing in it may be used. */ bad?: { why: string; cutOff: boolean } };
export interface Model {
  generate(role: string, req: ModelRequest, table: Models): Promise<ModelReply>;
}

export type CallOne = (m: Models['models'][string] & { base_url: string; api_key: string }, req: ModelRequest) => Promise<Omit<ModelReply, 'model' | 'listUsd'>>;

/** The provider said "too many requests" (or is down); `waitMs` if it told us how long. */
export class ProviderBusy extends Error {
  constructor(readonly waitMs: number | null, message: string) {
    super(message);
  }
}

/**
 * The model answered, but not with something we may act on: cut off, stopped by a filter, empty or malformed. The provider
 * works, so the model keeps serving others; whoever asked decides what to change before asking again.
 */
export class BadAnswer extends Error {
  model = '';
  listUsd = 0;
  constructor(why: string, readonly cutOff: boolean, readonly inputTokens = 0, readonly outputTokens = 0) {
    super(why);
  }
}

/** About four characters a token; tool schemas are not serialised here, so each counts as 400 characters. */
const roughTokens = (r: ModelRequest): number =>
  Math.ceil((r.system.length + JSON.stringify(r.messages).length + r.tools.reduce((n, t) => n + t.description.length + 400, 0)) / 4) + r.maxOutputTokens;

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Tries a role's models in order, staying inside each one's free limits. Usage is in the database, so a restart does not reset it. */
export class FreeTierRouter implements Model {
  private readonly coolUntil = new Map<string, number>();
  private readonly failures = new Map<string, number>();

  constructor(private readonly db: Db, private readonly call: CallOne, private readonly env: Record<string, string | undefined>, private readonly now: () => number = Date.now) {}

  available(table: Models): string[] {
    return Object.entries(table.models).filter(([, m]) => this.env[table.providers[m.provider]!.key_env]).map(([id]) => id);
  }

  /** Ms until this model may be called; 0 = now. `need` is roughly what the call will use. */
  private wait(id: string, m: { rpm: number; rpd: number; tpm?: number }, need: number): number {
    const now = this.now();
    const nth = (n: number, window: number): number => {
      const r = this.db.prepare('SELECT at_ms FROM model_call WHERE model=? AND at_ms>? ORDER BY at_ms DESC LIMIT 1 OFFSET ?').get(id, now - window, n - 1) as { at_ms: number } | undefined;
      return r ? r.at_ms + window - now : 0;
    };
    return Math.max(0, (this.coolUntil.get(id) ?? 0) - now, nth(m.rpm, MINUTE), nth(m.rpd, DAY), this.tokenWait(id, m.tpm, need));
  }

  /** Ms until enough of the last minute's tokens have expired. A call bigger than the whole limit is left to the provider. */
  private tokenWait(id: string, tpm: number | undefined, need: number): number {
    if (tpm === undefined) return 0;
    const now = this.now();
    const recent = this.db.prepare('SELECT at_ms, tokens FROM model_call WHERE model=? AND at_ms>? AND tokens>0 ORDER BY at_ms').all(id, now - MINUTE) as { at_ms: number; tokens: number }[];
    let used = recent.reduce((n, r) => n + r.tokens, 0);
    for (const r of recent) {
      if (used + need <= tpm) return 0;
      used -= r.tokens;
      if (used + need <= tpm || used === 0) return r.at_ms + MINUTE - now;
    }
    return 0;
  }

  async generate(role: string, req: ModelRequest, table: Models): Promise<ModelReply> {
    const ids = table.roles[role];
    if (!ids) throw new Error(`no model role ${role}`);
    const need = roughTokens(req);
    const badly = new Set(req.avoid);
    let soonest = Infinity;
    const problems: string[] = [];
    for (const id of [...ids.filter((x) => !badly.has(x)), ...ids.filter((x) => badly.has(x))]) {
      const m = table.models[id]!;
      const p = table.providers[m.provider]!;
      const api_key = this.env[p.key_env];
      if (!api_key) continue;
      const wait = this.wait(id, m, need + (m.thinking_tokens ?? 0));
      if (wait > 0) {
        soonest = Math.min(soonest, wait);
        continue;
      }
      const at = this.now();
      const log = (ok: number, tokens: number, error: string | null) => this.db.prepare('INSERT INTO model_call (model, at_ms, ok, tokens, error) VALUES (?,?,?,?,?)').run(id, at, ok, tokens, error);
      try {
        const r = await this.call({ ...m, base_url: p.base_url, api_key }, { ...req, messages: portable(req.messages, p.foreign_call_signature) });
        log(1, r.inputTokens + r.outputTokens, null);
        this.failures.delete(id);
        return { ...r, model: id, listUsd: (r.inputTokens * m.usd_in + r.outputTokens * m.usd_out) / 1e6 };
      } catch (e) {
        const why = e instanceof Error ? e.message : String(e);
        if (e instanceof BadAnswer) {
          log(0, e.inputTokens + e.outputTokens, why.slice(0, 500));
          this.failures.delete(id);
          e.model = id;
          e.listUsd = (e.inputTokens * m.usd_in + e.outputTokens * m.usd_out) / 1e6;
          throw e;
        }
        log(0, 0, why.slice(0, 500));
        // Unless the provider says how long, wait twice as long after each failure in a row: a hanging provider costs a full timeout every try.
        const row = this.failures.get(id) ?? 0;
        this.failures.set(id, row + 1);
        const cool = (e instanceof ProviderBusy ? e.waitMs : null) ?? Math.min(MINUTE * 2 ** row, 15 * MINUTE);
        this.coolUntil.set(id, this.now() + cool);
        soonest = Math.min(soonest, cool);
        problems.push(`${id}: ${why}`.slice(0, 200));
      }
    }
    if (soonest === Infinity) throw new Deferred(MINUTE, `no API key set for any ${role} model`);
    throw new Deferred(Math.min(soonest, 15 * MINUTE), problems.join(' | ') || 'every free model is at its limit');
  }
}
