import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS runs (
  run_id TEXT PRIMARY KEY,
  max_occurred_at_ms INTEGER NOT NULL,
  first_received_at_ms INTEGER NOT NULL,
  last_received_at_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  run_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  type TEXT NOT NULL,
  occurred_at_ms INTEGER NOT NULL,
  call_id TEXT,
  agent_id TEXT,
  payload TEXT NOT NULL,
  received_at_ms INTEGER NOT NULL,
  PRIMARY KEY (run_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_events_run_occurred ON events (run_id, occurred_at_ms);
CREATE INDEX IF NOT EXISTS idx_events_run_call ON events (run_id, call_id);
CREATE INDEX IF NOT EXISTS idx_events_run_agent ON events (run_id, agent_id);

CREATE TABLE IF NOT EXISTS calls (
  run_id TEXT NOT NULL,
  call_id TEXT NOT NULL,
  queued_at_ms INTEGER,
  answered_at_ms INTEGER,
  ended_at_ms INTEGER,
  end_reason TEXT CHECK (end_reason IS NULL OR end_reason IN ('completed', 'abandoned')),
  agent_id TEXT,
  from_number TEXT,
  queue TEXT,
  PRIMARY KEY (run_id, call_id)
);
CREATE INDEX IF NOT EXISTS idx_calls_run_queued ON calls (run_id, queued_at_ms);
CREATE INDEX IF NOT EXISTS idx_calls_run_ended ON calls (run_id, ended_at_ms);

CREATE TABLE IF NOT EXISTS agents (
  run_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('available', 'on_call', 'break', 'offline')),
  status_at_ms INTEGER NOT NULL,
  name TEXT,
  PRIMARY KEY (run_id, agent_id)
);
CREATE INDEX IF NOT EXISTS idx_agents_run_status ON agents (run_id, status);
`;

export function createDb(dbPath = 'data/app.db') {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(path.resolve(dbPath)), { recursive: true });
  }
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.exec(SCHEMA);
  return db;
}
