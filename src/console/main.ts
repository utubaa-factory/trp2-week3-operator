// npm run console   The owner's console, on its own port and apart from the agent, so neither can take the other down.
import { consoleDir } from './paths.ts';
import { createConsole } from './server.ts';

const log = (msg: string, extra: Record<string, unknown> = {}): void => console.log(JSON.stringify({ at: new Date().toISOString(), msg, ...extra }));
const port = Number(process.env.CONSOLE_PORT ?? 8140);
const server = createConsole({ dataDir: consoleDir, log }).listen(port, process.env.CONSOLE_HOST ?? '127.0.0.1', () => log('listening', { port }));
for (const s of ['SIGINT', 'SIGTERM'] as const) process.once(s, () => server.close(() => process.exit(0)));
