import express, { type NextFunction, type Request, type Response } from 'express';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { Auth } from './auth.ts';
import { isDemo, Runs, type Launch } from './runs.ts';
import { approvals, people, person, proof, read, today } from './views.ts';

export type ConsoleOptions = { dataDir: string; launch?: Launch; log?: (msg: string, extra?: Record<string, unknown>) => void };

const FONT = join(dirname(createRequire(import.meta.url).resolve('@fontsource-variable/schibsted-grotesk/package.json')), 'files');

const PUBLIC = join(import.meta.dirname, 'public');
/** The page, with each file's address carrying a mark of its contents: Cloudflare lets browsers keep files for hours. */
const page = (): string =>
  readFileSync(join(PUBLIC, 'index.html'), 'utf8').replace(/\/(app\.(?:css|js))"/g, (_m, f: string) => `/${f}?v=${createHash('sha256').update(readFileSync(join(PUBLIC, f))).digest('hex').slice(0, 12)}"`);

/** The owner's window on the agent. It reads finished and running demo markets, and can start the scripted ones. */
export function createConsole(o: ConsoleOptions): express.Express {
  const auth = new Auth(o.dataDir);
  const runs = new Runs(join(o.dataDir, 'runs'), o.launch);
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.set({
      'content-security-policy': "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'; object-src 'none'",
      'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'x-robots-tag': 'noindex',
    });
    next();
  });
  app.get('/healthz', (_req, res) => void res.json({ ok: true }));

  const api = express.Router();
  api.use((req, res, next) => {
    res.set('cache-control', 'no-store');
    // Another site's form cannot send JSON, so this and the SameSite cookie keep its posts out.
    if (req.method === 'POST' && !req.is('application/json')) return void res.status(415).json({ error: 'Send JSON.' });
    next();
  });
  api.use(express.json({ limit: '4kb' }));
  api.get('/session', (req, res) => void res.json({ state: auth.state(req.headers.cookie) }));
  api.post('/login', (req, res) => {
    const who = req.header('cf-connecting-ip') ?? req.ip ?? '';
    const r = auth.signIn(String((req.body as { password?: unknown }).password ?? ''), who, req.header('x-forwarded-proto') === 'https' || req.secure);
    if ('cookie' in r) return void res.set('set-cookie', r.cookie).json({ state: 'signed_in' });
    o.log?.('sign-in refused', { reason: r.refused });
    const [status, error] = { setup: [503, 'No password has been set yet.'], wrong: [401, 'That password is not right.'], wait: [429, 'Too many wrong passwords. Try again in 15 minutes.'] }[r.refused] as [number, string];
    res.status(status).json({ error });
  });
  api.post('/logout', (_req, res) => void res.set('set-cookie', auth.signOut).json({ state: 'signed_out' }));

  api.use((req, res, next) => (auth.state(req.headers.cookie) === 'signed_in' ? next() : void res.status(401).json({ error: 'Sign in first.' })));
  api.get('/runs', (_req, res) => void res.json({ runs: runs.list() }));
  api.post('/runs', (req, res) => {
    const { kind } = req.body as { kind?: unknown };
    if (!isDemo(kind)) return void res.status(400).json({ error: 'There is no such demo.' });
    const run = runs.start(kind);
    if (!run) return void res.status(409).json({ error: 'Another demo is still running. Wait for it to finish.' });
    o.log?.('demo started', { kind });
    res.status(202).json({ run });
  });
  const show = (path: string, view: (db: DatabaseSync, req: Request, id: string) => unknown): void => {
    api.get(`/runs/:run/${path}`, (req, res) => {
      const id = String(req.params.run);
      const file = runs.dbOf(id);
      const out = file ? read(file, (db) => view(db, req, id)) : null;
      if (out === null) return void res.status(404).json({ error: 'Not found.' });
      res.json(out);
    });
  };
  show('today', (db) => today(db));
  show('people', (db) => people(db));
  show('people/:id', (db, req) => person(db, String(req.params.id)));
  show('approvals', (db) => approvals(db));
  show('proof', (db, _req, id) => ({ ...proof(db), violations: runs.list().find((r) => r.id === id)?.violations ?? null }));
  api.use((_req, res) => void res.status(404).json({ error: 'Not found.' }));
  app.use('/api', api);

  app.use('/font', express.static(FONT, { maxAge: '30d', index: false }));
  app.get('/', (_req, res) => void res.set('cache-control', 'no-store').type('html').send(page()));
  app.use(express.static(PUBLIC, { index: false, maxAge: 0 }));
  app.use((err: Error & { status?: number }, _req: Request, res: Response, _next: NextFunction) => {
    if (!err.status || err.status >= 500) o.log?.('request failed', { error: err.message });
    res.status(err.status ?? 500).json({ error: err.status && err.status < 500 ? 'That request could not be read.' : 'The console could not read this. Check its log.' });
  });
  return app;
}
