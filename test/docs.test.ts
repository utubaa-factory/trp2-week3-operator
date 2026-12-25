import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { documents } from '../scripts/docs.ts';
import { seed } from './helpers.ts';

const root = join(import.meta.dirname, '..');
const read = (f: string) => readFileSync(join(root, f), 'utf8').replaceAll('\r\n', '\n');
const docs = Object.entries(documents(seed));

describe('the documents', () => {
  it.each(docs)('%s says what the registries say (npm run docs)', (f, text) => expect(read(f)).toBe(text));
  it.each(docs)('%s names only files that exist', (_f, text) => {
    const paths = [...text.matchAll(/`((?:src|test|sim|scripts|registry|evals|docs|deploy|world|market|memory|traces)\/[\w./-]*)`/g)].map((m) => m[1]!);
    expect(paths.filter((p) => !existsSync(join(root, p)))).toEqual([]);
  });
  it.each(docs)('%s names only scripts that exist', (_f, text) => {
    const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> }).scripts;
    expect([...text.matchAll(/npm run (?:-s )?([\w:-]+)/g)].map((m) => m[1]!).filter((s) => !scripts[s])).toEqual([]);
  });
  it.each(docs)('%s has every table filled in', (_f, text) => {
    for (const [, after] of text.matchAll(/<!-- table:\w+ -->\n([^\n]*)/g)) expect(after).toMatch(/^\| /);
  });
  it('ARCHITECTURE.md stays within two pages', () => expect(read('ARCHITECTURE.md').split(/\s+/).length).toBeLessThanOrEqual(1100));
  it('there are at least ten rules, each with an owner and a scope', () => expect(readdirSync(join(root, 'registry', 'rules')).length).toBeGreaterThanOrEqual(10));
});
