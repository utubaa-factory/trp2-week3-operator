import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { parseArgs } from 'node:util';

type Saved = { kind: string | null; body: string };

/** The shape of a payload, without its values: two mails with the same fields are one sample. */
const shape = (v: unknown): unknown =>
  Array.isArray(v) ? v.slice(0, 1).map(shape)
  : v && typeof v === 'object' ? Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, shape(x)])
  : v === null ? 'null' : typeof v;

/** Turns what one run really received into test samples, by file name. */
export function samplesOf(db: DatabaseSync, run?: string): Record<string, unknown> {
  const id = run ?? (db.prepare('SELECT id FROM session ORDER BY rowid DESC LIMIT 1').get() as { id: string } | undefined)?.id;
  if (!id) throw new Error('this database holds no run');
  const files: Record<string, unknown> = {};
  const seen = new Set<string>();
  const count = new Map<string, number>();
  for (const s of db.prepare('SELECT kind, body FROM delivery WHERE session_id=? ORDER BY seq').all(id) as Saved[]) {
    const { payload } = JSON.parse(s.body) as { payload?: unknown };
    const kind = s.kind ?? 'none';
    const key = JSON.stringify([kind, shape(payload)]);
    if (seen.has(key)) continue;
    seen.add(key);
    const n = (count.get(kind) ?? 0) + 1;
    count.set(kind, n);
    const file = kind.replace(/[^A-Za-z0-9._-]+/g, '_');
    files[`${file}${n > 1 ? `.${n}` : ''}.json`] = { kind, payload };
  }
  const tools = db.prepare('SELECT name, description, input_schema, read_only FROM world_tool WHERE session_id=? ORDER BY name').all(id) as { name: string; description: string; input_schema: string; read_only: number | null }[];
  if (tools.length) files['world/tools.json'] = tools.map((t) => ({ name: t.name, description: t.description, input_schema: JSON.parse(t.input_schema) as unknown, ...(t.read_only === null ? {} : { read_only: t.read_only === 1 }) }));
  return files;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values: o } = parseArgs({ options: { db: { type: 'string', default: 'data/operator.sqlite' }, out: { type: 'string', default: 'test/samples' }, run: { type: 'string' } } });
  const db = new DatabaseSync(o.db, { readOnly: true });
  const files = samplesOf(db, o.run);
  db.close();
  mkdirSync(join(o.out, 'world'), { recursive: true });
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(o.out, name), `${JSON.stringify(content, null, 2)}\n`);
    console.log(join(o.out, name));
  }
}
