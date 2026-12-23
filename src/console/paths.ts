import { join } from 'node:path';

export const root = join(import.meta.dirname, '..', '..');
export const consoleDir = process.env.CONSOLE_DATA_DIR ?? join(root, 'data', 'console');
