import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

const SCHEMA = `
CREATE TABLE session (
  id TEXT PRIMARY KEY,
  state TEXT NOT NULL CHECK (state IN ('running','stopped')),
  envelope TEXT NOT NULL,             -- start_session input; holds world tokens, never logged or returned
  virtual_ms INTEGER NOT NULL DEFAULT 0,
  started_at TEXT NOT NULL,
  stopped_at TEXT, stop_reason TEXT
) STRICT;
CREATE TABLE event (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES session(id),
  event_key TEXT NOT NULL,
  body TEXT NOT NULL, body_hash TEXT NOT NULL, virtual_ms INTEGER NOT NULL,
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','processing','done','dead')),
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
  copies INTEGER NOT NULL DEFAULT 1, conflicting_copies INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  UNIQUE (session_id, event_key)
) STRICT;
CREATE INDEX event_ready ON event(state, seq);
CREATE TABLE outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES session(id),
  idem_key TEXT NOT NULL,
  kind TEXT NOT NULL, action TEXT NOT NULL, action_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ready','sending','done','held','declined','blocked','uncertain','dead')),
  tier TEXT NOT NULL, reasons TEXT NOT NULL, policy_hash TEXT NOT NULL,
  approved_action_hash TEXT, approved_policy_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
  source_event INTEGER REFERENCES event(seq), result TEXT, error TEXT,
  UNIQUE (session_id, idem_key)
) STRICT;
CREATE INDEX outbox_ready ON outbox(state, seq);
CREATE TABLE opt_out (
  session_id TEXT NOT NULL REFERENCES session(id), contact_hash TEXT NOT NULL,
  source_event INTEGER REFERENCES event(seq),
  PRIMARY KEY (session_id, contact_hash)
) STRICT;
CREATE TABLE registry_version (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES session(id),
  kind TEXT NOT NULL, id TEXT NOT NULL, hash TEXT NOT NULL, body TEXT NOT NULL,
  effective_ms INTEGER NOT NULL, source TEXT NOT NULL
) STRICT;
CREATE INDEX registry_current ON registry_version(session_id, kind, id, effective_ms);
PRAGMA user_version = 1;
`;

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  // FULL: an acknowledged event must survive a power loss, not only a process crash.
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  if (version === 0) tx(db, () => db.exec(SCHEMA));
  else if (version !== 1) throw new Error(`database schema version ${version} is not supported`);
  return db;
}

export function tx<T>(db: Db, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
