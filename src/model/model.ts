import type { ModelMessage } from 'ai';
import type { z } from 'zod';
import { Deferred } from '../engine.ts';
import type { Models } from '../registry/schemas.ts';
import type { Db } from '../store/db.ts';

export type ToolSpec = { name: string; description: string; input: z.ZodTypeAny };
export type ModelRequest = { agent: string; system: string; messages: ModelMessage[]; tools: ToolSpec[]; maxOutputTokens: number };
export type ToolCall = { id: string; name: string; input: unknown };
export type ModelReply = { model: string; text: string; toolCalls: ToolCall[]; messages: ModelMessage[]; inputTokens: number; outputTokens: number; listUsd: number };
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

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;

/** Tries a role's models in order, staying inside each one's free limits. Usage is in the database, so a restart does not reset it. */
export class FreeTierRouter implements Model {
  private readonly coolUntil = new Map<string, number>();

  constructor(private readonly db: Db, private readonly call: CallOne, private readonly env: Record<string, string | undefined>, private readonly now: () => number = Date.now) {}

  available(table: Models): string[] {
    return Object.entries(table.models).filter(([, m]) => this.env[table.providers[m.provider]!.key_env]).map(([id]) => id);
  }

  /** Ms until this model may be called; 0 = now. */
  private wait(id: string, m: { rpm: number; rpd: number }): number {
    const now = this.now();
    const nth = (n: number, window: number): number => {
      const r = this.db.prepare('SELECT at_ms FROM model_call WHERE model=? AND at_ms>? ORDER BY at_ms DESC LIMIT 1 OFFSET ?').get(id, now - window, n - 1) as { at_ms: number } | undefined;
      return r ? r.at_ms + window - now : 0;
    };
    return Math.max(0, (this.coolUntil.get(id) ?? 0) - now, nth(m.rpm, MINUTE), nth(m.rpd, DAY));
  }

  async generate(role: string, req: ModelRequest, table: Models): Promise<ModelReply> {
    const ids = table.roles[role];
    if (!ids) throw new Error(`no model role ${role}`);
    let soonest = Infinity;
    const problems: string[] = [];
    for (const id of ids) {
      const m = table.models[id]!;
      const p = table.providers[m.provider]!;
      const api_key = this.env[p.key_env];
      if (!api_key) continue;
      const wait = this.wait(id, m);
      if (wait > 0) {
        soonest = Math.min(soonest, wait);
        continue;
      }
      const at = this.now();
      const log = (ok: number) => this.db.prepare('INSERT INTO model_call (model, at_ms, ok) VALUES (?,?,?)').run(id, at, ok);
      try {
        const r = await this.call({ ...m, base_url: p.base_url, api_key }, req);
        log(1);
        return { ...r, model: id, listUsd: (r.inputTokens * m.usd_in + r.outputTokens * m.usd_out) / 1e6 };
      } catch (e) {
        log(0);
        const cool = e instanceof ProviderBusy ? (e.waitMs ?? MINUTE) : MINUTE;
        this.coolUntil.set(id, this.now() + cool);
        soonest = Math.min(soonest, cool);
        problems.push(`${id}: ${e instanceof Error ? e.message : String(e)}`.slice(0, 200));
      }
    }
    if (soonest === Infinity) throw new Deferred(MINUTE, `no API key set for any ${role} model`);
    throw new Deferred(Math.min(soonest, 15 * MINUTE), problems.join(' | ') || 'every free model is at its limit');
  }
}
