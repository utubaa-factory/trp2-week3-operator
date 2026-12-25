import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { Engine } from './engine.ts';
import { team } from './agents/team.ts';
import { createApp } from './frontdoor/server.ts';
import { callLive } from './model/live.ts';
import { FreeTierRouter } from './model/model.ts';
import { readSeed } from './registry/registry.ts';
import { lockDb, openDb } from './store/db.ts';
import { World } from './world/world.ts';

const env = z
  .object({
    OPERATOR_SIGNING_SECRET: z.string().min(16),
    PORT: z.coerce.number().int().default(8080),
    DB_PATH: z.string().default('data/operator.sqlite'),
    REGISTRY_DIR: z.string().default(join(import.meta.dirname, '..', 'registry')),
    DELIVER_WAIT_MS: z.coerce.number().int().max(110_000).default(50_000),
    AGENT_NAME: z.string().default('operator-agent'),
    AGENT_VERSION: z.string().default('0.1.0'),
  })
  .parse(process.env);

const log = (msg: string, extra: Record<string, unknown> = {}): void => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

mkdirSync(dirname(env.DB_PATH), { recursive: true });
const unlock = lockDb(env.DB_PATH);
const db = openDb(env.DB_PATH);
const model = new FreeTierRouter(db, callLive, process.env);
const world = new World(db, { log });
const engine = new Engine(db, { seed: readSeed(env.REGISTRY_DIR), handler: team(model), services: world.services(), mayWrite: (id) => world.ready(id), mayHandle: (id) => world.known(id), log });
world.attach(engine);
engine.start();
let goingDown = false;
const current = engine.sessions.newest();
if (current?.state === 'running') world.open(current.id);
const server = createApp({ engine, restarting: () => goingDown || (current?.state === 'running' && !world.known(current.id)), onError: (error, event_id) => log('deliver failed', { event_id, error }), secret: env.OPERATOR_SIGNING_SECRET, waitMs: env.DELIVER_WAIT_MS, onRun: (id) => world.open(id), before: (id, kind, payload) => world.before(id, kind, payload), about: (id, payload) => world.about(id, payload), emailOf: (id, person) => world.emailOf(id, person), secrets: [env.OPERATOR_SIGNING_SECRET], info: { name: env.AGENT_NAME, version: env.AGENT_VERSION }, log }).listen(env.PORT, () => log('listening', { port: env.PORT }));

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    goingDown = true;
    server.close();
    void Promise.all([engine.close(), world.close()]).then(() => {
      engine.db.close();
      unlock();
      process.exit(0);
    });
  });
