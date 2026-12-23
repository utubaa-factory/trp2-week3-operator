// npm run console:password   Asks for the console password without showing it, and stores only its hash.
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { consoleDir } from './paths.ts';
import { setPassword } from './auth.ts';

const silent = new Writable({ write: (_c, _e, done) => done() });
const rl = createInterface({ input: process.stdin, output: silent, terminal: Boolean(process.stdin.isTTY) });
const lines = rl[Symbol.asyncIterator]();
const ask = async (text: string): Promise<string> => {
  process.stdout.write(text);
  const { value } = await lines.next();
  process.stdout.write('\n');
  return (value as string | undefined) ?? '';
};
const password = await ask('New console password (at least 12 characters, not shown while you type): ');
const again = await ask('Type it again: ');
rl.close();
try {
  if (password !== again) throw new Error('The two did not match. Nothing was changed.');
  setPassword(consoleDir, password);
  console.log('Saved. Anyone who was signed in has to sign in again.');
} catch (e) {
  console.error((e as Error).message);
  process.exitCode = 1;
}
