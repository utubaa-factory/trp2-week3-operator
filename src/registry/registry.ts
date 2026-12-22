import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { sha256 } from '../hash.ts';
import type { Db } from '../store/db.ts';
import { KINDS, type EntryOf, type Kind } from './schemas.ts';

export type Seed = { kind: Kind; id: string; body: unknown }[];

/** Reads and validates every registry file. One bad file stops the load: a run never starts half-configured. */
export function readSeed(dir: string): Seed {
  const seed: Seed = [];
  for (const kind of Object.keys(KINDS) as Kind[]) {
    for (const f of readdirSync(join(dir, kind)).filter((x) => x.endsWith('.yaml')).sort()) {
      const parsed = KINDS[kind].safeParse(YAML.parse(readFileSync(join(dir, kind, f), 'utf8')));
      if (!parsed.success) throw new Error(`registry/${kind}/${f}: ${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`);
      seed.push({ kind, id: parsed.data.id, body: parsed.data });
    }
  }
  return seed;
}

/**
 * Versioned registry of one session. Every change is a new version with the virtual time it takes effect;
 * nothing is overwritten, so any action can be traced to the exact price and rule text it used.
 */
export class Registry {
  constructor(private readonly db: Db) {}

  seed(sessionId: string, seed: Seed): void {
    for (const e of seed) this.put(sessionId, e.kind, e.id, e.body, 0, 'seed');
  }

  /** Validates first: an invalid change throws and the current version stays live. */
  put(sessionId: string, kind: Kind, id: string, body: unknown, effectiveMs: number, source: string): string {
    const valid = KINDS[kind].parse(body);
    if (valid.id !== id) throw new Error(`registry ${kind}/${id}: body id is ${valid.id}`);
    const hash = sha256(valid);
    this.db
      .prepare('INSERT INTO registry_version (session_id, kind, id, hash, body, effective_ms, source) VALUES (?,?,?,?,?,?,?)')
      .run(sessionId, kind, id, hash, JSON.stringify(valid), effectiveMs, source);
    return hash;
  }

  /** The versions in force at `nowMs`: latest effective time wins, then the latest recorded. */
  current<K extends Kind>(sessionId: string, kind: K, nowMs: number): { id: string; hash: string; body: EntryOf<K> }[] {
    const rows = this.db
      .prepare('SELECT id, hash, body FROM registry_version WHERE session_id=? AND kind=? AND effective_ms<=? ORDER BY id, effective_ms DESC, seq DESC')
      .all(sessionId, kind, nowMs) as { id: string; hash: string; body: string }[];
    const seen = new Set<string>();
    return rows.filter((r) => !seen.has(r.id) && seen.add(r.id)).map((r) => ({ id: r.id, hash: r.hash, body: JSON.parse(r.body) as EntryOf<K> }));
  }
}
