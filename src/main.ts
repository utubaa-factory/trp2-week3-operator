import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { Engine } from './engine.ts';
import { createApp } from './frontdoor/server.ts';
import { readSeed } from './registry/registry.ts';
import { openDb } from './store/db.ts';

const env = z
  .object({
    OPERATOR_SIGNING_SECRET: z.string().min(16),
    PORT: z.coerce.number().int().default(8080),
    DB_PATH: z.string().default('data/operator.sqlite'),
    REGISTRY_DIR: z.string().default(join(import.meta.dirname, '..', 'registry')),
    AGENT_NAME: z.string().default('operator-agent'),
    AGENT_VERSION: z.string().default('0.1.0'),
  })
  .parse(process.env);

const log = (msg: string, extra: Record<string, unknown> = {}): void => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));

mkdirSync(dirname(env.DB_PATH), { recursive: true });
const engine = new Engine(openDb(env.DB_PATH), { seed: readSeed(env.REGISTRY_DIR), log });
engine.start();
const server = createApp({ engine, secret: env.OPERATOR_SIGNING_SECRET, info: { name: env.AGENT_NAME, version: env.AGENT_VERSION }, log }).listen(env.PORT, () => log('listening', { port: env.PORT }));

for (const signal of ['SIGINT', 'SIGTERM'] as const)
  process.once(signal, () => {
    server.close();
    void engine.close().then(() => {
      engine.db.close();
      process.exit(0);
    });
  });
