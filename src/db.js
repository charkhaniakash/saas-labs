import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '@libsql/client';

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS runs (
    run_id TEXT PRIMARY KEY,
    max_occurred_at_ms INTEGER NOT NULL,
    first_received_at_ms INTEGER NOT NULL,
    last_received_at_ms INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS events (
    run_id TEXT NOT NULL,
    event_id TEXT NOT NULL,
    type TEXT NOT NULL,
    occurred_at_ms INTEGER NOT NULL,
    call_id TEXT,
    agent_id TEXT,
    payload TEXT NOT NULL,
    received_at_ms INTEGER NOT NULL,
    PRIMARY KEY (run_id, event_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_events_run_occurred ON events (run_id, occurred_at_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_events_run_call ON events (run_id, call_id)`,
  `CREATE INDEX IF NOT EXISTS idx_events_run_agent ON events (run_id, agent_id)`,
  `CREATE TABLE IF NOT EXISTS calls (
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
  )`,
  `CREATE INDEX IF NOT EXISTS idx_calls_run_queued ON calls (run_id, queued_at_ms)`,
  `CREATE INDEX IF NOT EXISTS idx_calls_run_ended ON calls (run_id, ended_at_ms)`,
  `CREATE TABLE IF NOT EXISTS agents (
    run_id TEXT NOT NULL,
    agent_id TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('available', 'on_call', 'break', 'offline')),
    status_at_ms INTEGER NOT NULL,
    name TEXT,
    PRIMARY KEY (run_id, agent_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agents_run_status ON agents (run_id, status)`,
];

function localConfig(dbPath) {
  if (dbPath === ':memory:') return { url: ':memory:', remote: false };
  const absolute = path.resolve(dbPath);
  fs.mkdirSync(path.dirname(absolute), { recursive: true });
  return { url: `file:${absolute}`, remote: false };
}

function resolveConfig(input) {
  if (typeof input === 'string') return localConfig(input);
  const options = input ?? {};
  const tursoUrl = typeof options.tursoUrl === 'string' ? options.tursoUrl.trim() : '';
  if (tursoUrl) {
    return {
      url: tursoUrl,
      authToken: typeof options.tursoToken === 'string' && options.tursoToken.trim() ? options.tursoToken.trim() : undefined,
      remote: true,
    };
  }
  if (typeof options.url === 'string' && options.url.trim()) {
    const url = options.url.trim();
    return { url, authToken: options.authToken, remote: !/^(file:|:memory:)/.test(url) };
  }
  return localConfig(options.databasePath || 'data/app.db');
}

function toPlainRow(result, row) {
  const plain = {};
  result.columns.forEach((column, index) => {
    plain[column] = row[column] !== undefined ? row[column] : row[index];
  });
  return plain;
}

async function executeOn(executor, sql, args) {
  const result = await executor.execute({ sql, args });
  return {
    rowsAffected: result.rowsAffected,
    rows: result.rows.map((row) => toPlainRow(result, row)),
  };
}

function wrapClient(client) {
  return {
    execute(sql, args = []) {
      return executeOn(client, sql, args);
    },
    async queryOne(sql, args = []) {
      const result = await executeOn(client, sql, args);
      return result.rows[0];
    },
    async queryAll(sql, args = []) {
      const result = await executeOn(client, sql, args);
      return result.rows;
    },
    async transaction(work) {
      const tx = await client.transaction('write');
      try {
        const result = await work({
          execute(sql, args = []) {
            return executeOn(tx, sql, args);
          },
        });
        await tx.commit();
        return result;
      } catch (err) {
        try {
          await tx.rollback();
        } catch {
        }
        try {
          await tx.close();
        } catch {
        }
        throw err;
      }
    },
    close() {
      client.close();
    },
  };
}

export async function createDb(input) {
  const config = resolveConfig(input);
  const client = createClient({ url: config.url, authToken: config.authToken });
  if (!config.remote) {
    await client.execute('PRAGMA journal_mode = WAL');
  }
  await client.batch(SCHEMA_STATEMENTS.map((sql) => ({ sql })), 'write');
  return wrapClient(client);
}

export async function createDbFromEnv(env = process.env) {
  return createDb({
    tursoUrl: env.TURSO_DATABASE_URL,
    tursoToken: env.TURSO_AUTH_TOKEN,
    databasePath: env.DATABASE_PATH || 'data/app.db',
  });
}
