// One operator process with a tiny outside world kept in a file. Usage: crash.child.ts <dir> <mail|order|call> <never|thinking|before|after>
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Engine, type Service } from '../src/engine.ts';
import type { ActionInput } from '../src/policy/gate.ts';
import { readSeed } from '../src/registry/registry.ts';
import { openDb } from '../src/store/db.ts';

const [dir, what, crash] = process.argv.slice(2) as [string, 'mail' | 'order' | 'call', string];
const world = join(dir, 'world.txt');
const dieHere = async (point: string) => { if (crash === point) { process.kill(process.pid, 'SIGKILL'); await new Promise((r) => setTimeout(r, 60_000)); } };
const outside: Service = {
  idempotent: false,
  lookupFinalMs: 0, // a file: whatever a dead process did not write will never appear
  send: async ({ idemKey }) => { await dieHere('before'); appendFileSync(world, `${idemKey}\n`); await dieHere('after'); return { ok: true }; },
  find: async ({ idemKey }) => (existsSync(world) && readFileSync(world, 'utf8').includes(idemKey) ? { ok: true } : null),
};
const quiet: Service = { idempotent: true, send: async () => ({}) };
const actions: Record<typeof what, ActionInput> = {
  mail: { kind: 'send_mail', subject: 'h', step: '1', to: 'h@x.test', payload: { body: 'Hello' } },
  order: { kind: 'place_order', subject: 'h', step: 'order/x', product_id: 'delivery-harness' },
  call: { kind: 'book_call', subject: 'h', step: 'call/x', to: 'h@x.test', payload: { when: 'Thursday' } },
};
const engine = new Engine(openDb(join(dir, 'db.sqlite')), {
  seed: readSeed(join(import.meta.dirname, '..', 'registry')),
  services: { mail: outside, delivery: outside, calendar: outside, approvals: quiet, pipeline: quiet },
  handler: () => async (e) => { if (e.body.type === 'owner_decision') return { approvals: [{ ref: String(e.body.ref), approve: true }] }; if (e.event_key !== 'work') return {}; await dieHere('thinking'); return { actions: [actions[what]] }; },
});
if (!engine.sessions.get('s')) {
  engine.sessions.start('s', {}, 0);
  engine.db.prepare("INSERT INTO prospect (session_id,id,name,email,stage) VALUES ('s','h','H','h@x.test','pilot_agreed')").run();
  engine.events.ingest('s', 'work', {}, 1);
}
for (let i = 0; i < 6; i++) {
  await engine.drain();
  for (const a of engine.db.prepare("SELECT id FROM approval WHERE state='open'").all() as { id: string }[]) engine.events.ingest('s', `yes-${a.id}`, { type: 'owner_decision', ref: a.id, approve: true }, null);
  await new Promise((r) => setTimeout(r, 150));
}
console.log(JSON.stringify({ ...engine.counts('s').outbox, approvals: engine.db.prepare('SELECT state FROM approval').all().map((a) => a.state) }));
