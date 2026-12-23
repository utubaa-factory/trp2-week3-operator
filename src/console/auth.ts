import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const COOKIE = 'console';
const LASTS_MS = 12 * 3_600_000;
const WINDOW_MS = 15 * 60_000;
const TRIES = { each: 5, all: 60 };

/** key signs the sign-in cookies. It is new with every password, so changing the password signs everyone out. */
type Saved = { salt: string; hash: string; key: string };

const fileOf = (dataDir: string): string => join(dataDir, 'password.json');
const same = (a: Buffer, b: Buffer): boolean => a.length === b.length && timingSafeEqual(a, b);

/** Only a salted hash is stored. */
export function setPassword(dataDir: string, password: string): void {
  if (password.length < 12) throw new Error('Use at least 12 characters.');
  const salt = randomBytes(16).toString('hex');
  const saved: Saved = { salt, hash: scryptSync(password, salt, 32).toString('hex'), key: randomBytes(32).toString('hex') };
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(`${fileOf(dataDir)}.new`, JSON.stringify(saved), { mode: 0o600 });
  renameSync(`${fileOf(dataDir)}.new`, fileOf(dataDir));
}

export class Auth {
  private wrong: { who: string; at: number }[] = [];
  constructor(private dataDir: string, private now: () => number = Date.now) {}

  private saved(): Saved | null {
    try {
      return JSON.parse(readFileSync(fileOf(this.dataDir), 'utf8')) as Saved;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  state(cookies: string | undefined): 'setup' | 'signed_out' | 'signed_in' {
    const saved = this.saved();
    if (!saved) return 'setup';
    const token = cookies?.split(/;\s*/).find((c) => c.startsWith(`${COOKIE}=`))?.slice(COOKIE.length + 1) ?? '';
    const [until, mark] = token.split('.');
    const good = until && mark && same(Buffer.from(mark), Buffer.from(this.sign(saved, until))) && Number(until) > this.now();
    return good ? 'signed_in' : 'signed_out';
  }

  /** The cookie to set, or why not. `who` is the caller's address; the total is limited too, because an address can be faked. */
  signIn(password: string, who: string, https: boolean): { cookie: string } | { refused: 'setup' | 'wrong' | 'wait' } {
    const saved = this.saved();
    if (!saved) return { refused: 'setup' };
    this.wrong = this.wrong.filter((w) => w.at > this.now() - WINDOW_MS);
    if (this.wrong.length >= TRIES.all || this.wrong.filter((w) => w.who === who).length >= TRIES.each) return { refused: 'wait' };
    if (!same(scryptSync(password, saved.salt, 32), Buffer.from(saved.hash, 'hex'))) {
      this.wrong.push({ who, at: this.now() });
      return { refused: 'wrong' };
    }
    const until = String(this.now() + LASTS_MS);
    return { cookie: `${COOKIE}=${until}.${this.sign(saved, until)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${LASTS_MS / 1000}${https ? '; Secure' : ''}` };
  }

  readonly signOut = `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
  private sign = (s: Saved, until: string): string => createHmac('sha256', s.key).update(until).digest('hex');
}
