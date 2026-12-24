// One of several processes that try to take the same send at the same moment. Usage: claim.child.ts <db> <file that says go>
import { existsSync } from 'node:fs';
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/store/db.ts';
const [path, go] = process.argv.slice(2) as [string, string];
const { outbox } = new Engine(openDb(path), { seed: [] });
process.stdout.write('ready ');
while (!existsSync(go)); // all of them wait for the same moment
process.stdout.write(outbox.claim(Date.now())?.row.kind ?? 'nothing');
