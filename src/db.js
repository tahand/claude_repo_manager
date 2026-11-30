import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { config } from './config.js';

export const db = new DatabaseSync(path.join(config.dataDir, 'portal.db'));

db.exec(`
PRAGMA journal_mode = WAL;

CREATE TABLE IF NOT EXISTS transactions (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  ts          TEXT NOT NULL,
  repo        TEXT,
  kind        TEXT NOT NULL,      -- git | github | claude | project | system
  action      TEXT NOT NULL,
  command     TEXT,
  params      TEXT,
  status      TEXT NOT NULL,      -- ok | error | blocked | running
  duration_ms INTEGER,
  output      TEXT,
  error       TEXT,
  branch      TEXT,
  head        TEXT,
  snapshot_id INTEGER,
  ref_id      TEXT                -- e.g. claude run id
);
CREATE INDEX IF NOT EXISTS ix_tx_repo ON transactions(repo, id);
CREATE INDEX IF NOT EXISTS ix_tx_kind ON transactions(kind, id);

CREATE TABLE IF NOT EXISTS snapshots (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  ts            TEXT NOT NULL,
  repo          TEXT NOT NULL,
  reason        TEXT,
  branch        TEXT,
  head          TEXT,
  upstream      TEXT,
  ahead         INTEGER,
  behind        INTEGER,
  dirty_count   INTEGER,
  status_json   TEXT,
  branches_json TEXT,
  hash          TEXT
);
CREATE INDEX IF NOT EXISTS ix_snap_repo ON snapshots(repo, id);

CREATE TABLE IF NOT EXISTS claude_runs (
  id              TEXT PRIMARY KEY,
  repo            TEXT NOT NULL,
  session_id      TEXT,
  resumed_from    TEXT,
  prompt          TEXT,
  permission_mode TEXT,
  model           TEXT,
  started         TEXT,
  ended           TEXT,
  status          TEXT,
  result          TEXT,
  cost_usd        REAL,
  num_turns       INTEGER,
  head_before     TEXT,
  head_after      TEXT,
  transaction_id  INTEGER
);
CREATE INDEX IF NOT EXISTS ix_runs_repo ON claude_runs(repo, started);
CREATE INDEX IF NOT EXISTS ix_runs_session ON claude_runs(session_id);

CREATE TABLE IF NOT EXISTS claude_events (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id TEXT NOT NULL,
  seq    INTEGER NOT NULL,
  ts     TEXT NOT NULL,
  event  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_events_run ON claude_events(run_id, seq);

CREATE TABLE IF NOT EXISTS local_items (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  repo    TEXT NOT NULL,
  title   TEXT NOT NULL,
  body    TEXT,
  stage   TEXT NOT NULL,
  created TEXT NOT NULL,
  updated TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_items_repo ON local_items(repo);
`);

// Any run that was "running" when the server stopped is no longer running.
db.prepare(`UPDATE claude_runs SET status = 'interrupted' WHERE status = 'running'`).run();
db.prepare(`UPDATE transactions SET status = 'error', error = 'server restarted while running' WHERE status = 'running'`).run();

export const now = () => new Date().toISOString();
