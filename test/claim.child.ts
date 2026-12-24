// One of several processes that try to take the same send at the same moment. Usage: claim.child.ts <db> <when, epoch ms>
import { Engine } from '../src/engine.ts';
import { openDb } from '../src/store/db.ts';
const [path, at] = process.argv.slice(2) as [string, string];
const { outbox } = new Engine(openDb(path), { seed: [] });
while (Date.now() < Number(at)); // all of them wait for the same moment
process.stdout.write(outbox.claim(Date.now()) ? 'took it' : 'nothing');
