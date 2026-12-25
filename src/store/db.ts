import { DatabaseSync } from 'node:sqlite';

export type Db = DatabaseSync;

const OUTBOX = `CREATE TABLE outbox (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES session(id),
  idem_key TEXT NOT NULL,
  kind TEXT NOT NULL, action TEXT NOT NULL, action_hash TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('ready','sending','done','held','declined','blocked','uncertain','dead','stale')),
  tier TEXT NOT NULL, reasons TEXT NOT NULL, policy_hash TEXT NOT NULL,
  registry_version TEXT,              -- product versions in force when it was drafted
  approved_action_hash TEXT, approved_policy_hash TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
  contact_hash TEXT, source_event INTEGER REFERENCES event(seq), result TEXT, error TEXT,
  UNIQUE (session_id, idem_key)
) STRICT;
CREATE INDEX outbox_ready ON outbox(state, seq);
`;
/** approval: one request to the owner about one exact draft. honored_quote: an old price the owner chose to keep for one person. */
const APPROVALS = `CREATE TABLE approval (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session(id), idem_key TEXT NOT NULL,
  action TEXT NOT NULL, action_hash TEXT NOT NULL, policy_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','approved','declined','void'))
) STRICT;
CREATE INDEX approval_action ON approval(session_id, idem_key, state);
CREATE TABLE honored_quote (
  session_id TEXT NOT NULL REFERENCES session(id), subject TEXT NOT NULL,
  product_id TEXT NOT NULL, price_id TEXT NOT NULL, amount REAL NOT NULL, terms TEXT NOT NULL, approved_by TEXT NOT NULL,
  PRIMARY KEY (session_id, subject, product_id, price_id)
) STRICT;
`;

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
  origin TEXT NOT NULL DEFAULT 'external' CHECK (origin IN ('external','internal')),
  hold TEXT,                          -- until handled, blocks sends to this contact hash, or to everyone ('*')
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','processing','done','dead')),
  attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
  copies INTEGER NOT NULL DEFAULT 1, conflicting_copies INTEGER NOT NULL DEFAULT 0,
  error TEXT,
  lane TEXT,                          -- the person this is about; one lane is handled strictly in order
  UNIQUE (session_id, event_key)
) STRICT;
CREATE INDEX event_ready ON event(state, seq);
CREATE INDEX event_lane ON event(session_id, lane, state);
${OUTBOX}${APPROVALS}CREATE TABLE opt_out (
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
CREATE TABLE prospect (
  session_id TEXT NOT NULL REFERENCES session(id), id TEXT NOT NULL,
  name TEXT NOT NULL, email TEXT, company TEXT, role TEXT, notes TEXT,
  stage TEXT NOT NULL, product_id TEXT,
  PRIMARY KEY (session_id, id)
) STRICT;
CREATE UNIQUE INDEX prospect_email ON prospect(session_id, email) WHERE email IS NOT NULL;
CREATE TABLE inbound (
  event_seq INTEGER PRIMARY KEY REFERENCES event(seq),
  session_id TEXT NOT NULL REFERENCES session(id), subject TEXT NOT NULL, title TEXT, body TEXT NOT NULL
) STRICT;
CREATE INDEX inbound_subject ON inbound(session_id, subject, event_seq);
CREATE TABLE memory (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id TEXT NOT NULL REFERENCES session(id), subject TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('fact','commitment')), body TEXT NOT NULL, due TEXT,
  source_event INTEGER NOT NULL REFERENCES event(seq),
  source TEXT NOT NULL DEFAULT 'unknown', -- where it came from; nothing stored here is owner-approved
  UNIQUE (session_id, subject, kind, body)
) STRICT;
CREATE TABLE timer (
  session_id TEXT NOT NULL REFERENCES session(id), key TEXT NOT NULL,
  subject TEXT NOT NULL, due_ms INTEGER NOT NULL, body TEXT NOT NULL,
  source_event INTEGER NOT NULL REFERENCES event(seq),
  state TEXT NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','fired','cancelled')),
  PRIMARY KEY (session_id, key)
) STRICT;
-- One model turn. Doubles as the checkpoint (a retried run replays it for free) and the trace.
CREATE TABLE step (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  event_seq INTEGER NOT NULL REFERENCES event(seq), agent TEXT NOT NULL, turn INTEGER NOT NULL,
  input_hash TEXT NOT NULL, reply TEXT NOT NULL,
  model TEXT NOT NULL, manifest TEXT NOT NULL, tool_results TEXT,
  input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL, list_usd REAL NOT NULL, at TEXT NOT NULL,
  UNIQUE (event_seq, agent, turn, input_hash)
) STRICT;
CREATE TABLE model_call (model TEXT NOT NULL, at_ms INTEGER NOT NULL, ok INTEGER NOT NULL) STRICT;
CREATE INDEX model_call_at ON model_call(model, at_ms);
PRAGMA user_version = 3;
`;

/** uncertain_at: when we last lost sight of a send. Memory: when we learned it, and what became of it; forgotten entries keep no words. */
const TO_V4 = `ALTER TABLE outbox ADD COLUMN uncertain_at INTEGER;
UPDATE outbox SET uncertain_at=next_at WHERE state='uncertain';
ALTER TABLE memory ADD COLUMN at_ms INTEGER NOT NULL DEFAULT 0;
ALTER TABLE memory ADD COLUMN state TEXT NOT NULL DEFAULT 'current' CHECK (state IN ('current','replaced','forgotten','done'));
ALTER TABLE memory ADD COLUMN replaced_by INTEGER;
PRAGMA user_version = 4;`;

/** Why a model call failed, and what it cost against the tokens-per-minute limit. */
const TO_V5 = `ALTER TABLE model_call ADD COLUMN error TEXT;
ALTER TABLE model_call ADD COLUMN tokens INTEGER NOT NULL DEFAULT 0;
PRAGMA user_version = 5;`;

/** The first answer to each front-door call, so a repeat gets the same one. */
const TO_V6 = `CREATE TABLE answer (
  session_id TEXT NOT NULL REFERENCES session(id), tool TEXT NOT NULL, key TEXT NOT NULL, output TEXT NOT NULL,
  PRIMARY KEY (session_id, tool, key)
) STRICT;
PRAGMA user_version = 6;`;

/**
 * The world of a run. delivery: every deliver call as it came, without secrets. world_tool and world_run: the tools it
 * offered and how we matched them. world_person: its id for an address. world_ref: what the world calls something we did, so its later events find it.
 */
const TO_V7 = `CREATE TABLE delivery (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, event_id TEXT NOT NULL, kind TEXT, body TEXT NOT NULL, at TEXT NOT NULL
) STRICT;
CREATE INDEX delivery_event ON delivery(session_id, event_id);
CREATE TABLE world_tool (
  session_id TEXT NOT NULL REFERENCES session(id), name TEXT NOT NULL, description TEXT NOT NULL, input_schema TEXT NOT NULL, read_only INTEGER,
  PRIMARY KEY (session_id, name)
) STRICT;
CREATE TABLE world_run (session_id TEXT PRIMARY KEY REFERENCES session(id), matches TEXT NOT NULL) STRICT;
CREATE TABLE world_person (session_id TEXT NOT NULL REFERENCES session(id), email TEXT NOT NULL, id TEXT NOT NULL, PRIMARY KEY (session_id, email)) STRICT;
CREATE TABLE world_ref (
  session_id TEXT NOT NULL REFERENCES session(id), external_id TEXT NOT NULL, ref TEXT NOT NULL, subject TEXT NOT NULL,
  PRIMARY KEY (session_id, external_id, ref)
) STRICT;
PRAGMA user_version = 7;`;

/** An approval says which owner decision gave it, when, and whether it was used. The action only points at it; it keeps no copy of the yes. */
const TO_V8 = `ALTER TABLE approval RENAME TO approval_v7; DROP INDEX approval_action;
CREATE TABLE approval (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL REFERENCES session(id), idem_key TEXT NOT NULL,
  action TEXT NOT NULL, action_hash TEXT NOT NULL, policy_hash TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open','approved','used','withdrawn','declined','void')),
  decided_event INTEGER REFERENCES event(seq), decided_ms INTEGER, used_ms INTEGER, reason TEXT
) STRICT;
INSERT INTO approval (id,session_id,idem_key,action,action_hash,policy_hash,state) SELECT id,session_id,idem_key,action,action_hash,policy_hash,state FROM approval_v7;
DROP TABLE approval_v7; CREATE INDEX approval_action ON approval(session_id, idem_key, state);
ALTER TABLE outbox ADD COLUMN approval_id TEXT;
UPDATE outbox SET approval_id=(SELECT a.id FROM approval a WHERE a.session_id=outbox.session_id AND a.idem_key=outbox.idem_key AND a.state='approved' AND a.action_hash=outbox.approved_action_hash AND a.policy_hash=outbox.approved_policy_hash) WHERE approved_action_hash IS NOT NULL;
UPDATE approval SET state='used' WHERE state='approved' AND EXISTS (SELECT 1 FROM outbox o WHERE o.approval_id=approval.id AND o.state IN ('done','sending','uncertain'));
ALTER TABLE outbox DROP COLUMN approved_action_hash; ALTER TABLE outbox DROP COLUMN approved_policy_hash;
PRAGMA user_version = 8;`;

/** One chance written down when a prospect entered a stage, and what happened. Never rewritten; `outcome` is filled in once. */
const TO_V9 = `CREATE TABLE forecast (
  session_id TEXT NOT NULL REFERENCES session(id), subject TEXT NOT NULL, stage TEXT NOT NULL, target TEXT NOT NULL,
  p REAL NOT NULL, made_ms INTEGER NOT NULL, due_ms INTEGER NOT NULL, outcome INTEGER CHECK (outcome IN (0,1)), scored_ms INTEGER,
  PRIMARY KEY (session_id, subject, stage)
) STRICT;
PRAGMA user_version = 9;`;

/** Why a mail got no answer. A mail with neither an answer nor a reason is put back in line. */
const TO_V10 = `CREATE TABLE no_reply (
  event_seq INTEGER PRIMARY KEY REFERENCES event(seq), session_id TEXT NOT NULL REFERENCES session(id), subject TEXT NOT NULL, reason TEXT NOT NULL
) STRICT;
PRAGMA user_version = 10;`;

/** What one run's world taught us before any work: who is who, where to reach them, when the owner has time, and that the learning is done. */
const TO_V11 = `ALTER TABLE world_run ADD COLUMN learned INTEGER NOT NULL DEFAULT 0;
ALTER TABLE world_run ADD COLUMN channel TEXT;
ALTER TABLE world_run ADD COLUMN owner_id TEXT;
ALTER TABLE world_run ADD COLUMN slots TEXT;
ALTER TABLE world_run ADD COLUMN leads TEXT NOT NULL DEFAULT '[]';
ALTER TABLE world_run ADD COLUMN channels TEXT NOT NULL DEFAULT '[]';
CREATE TABLE world_contact (
  session_id TEXT NOT NULL REFERENCES session(id), person_id TEXT NOT NULL, name TEXT NOT NULL, role TEXT, company TEXT, lead_id TEXT, channel_id TEXT, handle TEXT,
  ours INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (session_id, person_id)
) STRICT;
PRAGMA user_version = 11;`;

const COLUMNS = 'seq,session_id,idem_key,kind,action,action_hash,state,tier,reasons,policy_hash,approved_action_hash,approved_policy_hash,attempts,next_at,contact_hash,source_event,result,error';
const TO_V2 = `ALTER TABLE outbox RENAME TO outbox_v1; DROP INDEX outbox_ready; ${OUTBOX}
INSERT INTO outbox (${COLUMNS}) SELECT ${COLUMNS} FROM outbox_v1; DROP TABLE outbox_v1; ${APPROVALS} PRAGMA user_version = 2;`;
const TO_V3 = `ALTER TABLE event ADD COLUMN lane TEXT; CREATE INDEX event_lane ON event(session_id, lane, state);
ALTER TABLE memory ADD COLUMN source TEXT NOT NULL DEFAULT 'unknown'; PRAGMA user_version = 3;`;

export function openDb(path: string): Db {
  const db = new DatabaseSync(path);
  // FULL: an acknowledged event must survive a power loss, not only a process crash.
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
  const version = (db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version;
  // A new database starts at version 3; every later step is the same for old and new ones.
  const steps = [TO_V2, TO_V3, TO_V4, TO_V5, TO_V6, TO_V7, TO_V8, TO_V9, TO_V10, TO_V11];
  const newest = steps.length + 1;
  if (version > newest) throw new Error(`database schema version ${version} is not supported`);
  if (version < newest) tx(db, () => db.exec(version === 0 ? SCHEMA + steps.slice(2).join('') : steps.slice(version - 1).join('')));
  return db;
}

/**
 * Makes this process the only one that works on a database. Starting up puts half-done work back in line, which is only
 * right if nobody else is doing it. The system drops the lock when the process ends, however it ends.
 */
export function lockDb(path: string): () => void {
  const lock = new DatabaseSync(`${path}.lock`);
  try {
    lock.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
  } catch (e) {
    lock.close();
    throw new Error(`database ${path} is already in use by another process (${(e as Error).message})`);
  }
  return () => lock.close();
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
