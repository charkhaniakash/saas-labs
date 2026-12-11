import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createDb } from '../src/db.js';
import { createApp } from '../src/server.js';
import { getRuns, getState } from '../src/stats.js';

const SECRET = 'test-secret';
const T0 = Date.parse('2026-01-15T23:50:00.000Z');
const at = (ms) => new Date(T0 + ms).toISOString();

function sign(body) {
  return 'sha256=' + createHmac('sha256', SECRET).update(body).digest('hex');
}

async function startServer(t) {
  const db = await createDb(':memory:');
  const server = createApp(db, SECRET).listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  t.after(async () => {
    server.close();
    await db.close();
  });
  return `http://127.0.0.1:${server.address().port}`;
}

let seq = 0;
async function send(base, runId, type, atMs, fields = {}) {
  const body = JSON.stringify({
    event_id: `${runId}-e${++seq}`, run_id: runId, type, occurred_at: at(atMs), ...fields,
  });
  const res = await fetch(`${base}/webhooks/calls`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': sign(body) },
    body,
  });
  assert.equal(res.status, 200);
}

async function getJson(base, path) {
  const res = await fetch(`${base}${path}`);
  assert.equal(res.status, 200);
  return res.json();
}

test('empty state returns null run, null clock and empty lists', async (t) => {
  const base = await startServer(t);
  const state = await getJson(base, '/api/state?run_id=never-seen');
  assert.equal(state.run_id, 'never-seen');
  assert.equal(state.clock_ms, null);
  assert.deepEqual(state.waiting_calls, []);
  assert.deepEqual(state.agents, []);
  assert.deepEqual(state.recent_calls, []);
  assert.equal(state.stats.total_calls, 0);

  const noRuns = await getJson(base, '/api/state');
  assert.equal(noRuns.run_id, null);
  assert.equal(noRuns.clock_ms, null);
});

test('waiting time uses the run simulated clock, not wall time', async (t) => {
  const base = await startServer(t);
  await send(base, 'r1', 'call.queued', 0, { call_id: 'c1', data: { from: '+1', queue: 'support' } });
  await send(base, 'r1', 'call.queued', 5000, { call_id: 'c2', data: { from: '+2', queue: 'support' } });
  await send(base, 'r1', 'agent.status_changed', 42000, { agent_id: 'a1', data: { status: 'available', name: 'Agent 1' } });

  const state = await getJson(base, '/api/state?run_id=r1');
  assert.equal(state.clock_ms, T0 + 42000);
  assert.deepEqual(state.waiting_calls.map((c) => c.call_id), ['c1', 'c2']);
  assert.equal(state.waiting_calls[0].wait_seconds, 42);
  assert.equal(state.waiting_calls[1].wait_seconds, 37);
  assert.equal(state.stats.waiting, 2);
});

test('recent calls carry derived outcomes sorted by last activity', async (t) => {
  const base = await startServer(t);
  await send(base, 'r1', 'call.queued', 0, { call_id: 'c1', data: { from: '+1', queue: 'support' } });
  await send(base, 'r1', 'call.answered', 10000, { call_id: 'c1', agent_id: 'a1' });
  await send(base, 'r1', 'call.ended', 70000, { call_id: 'c1', data: { reason: 'completed' } });
  await send(base, 'r1', 'call.queued', 0, { call_id: 'c2', data: {} });
  await send(base, 'r1', 'call.ended', 3000, { call_id: 'c2', data: { reason: 'abandoned' } });
  await send(base, 'r1', 'call.answered', 2000, { call_id: 'c3', agent_id: 'a1' });
  await send(base, 'r1', 'call.queued', 1000, { call_id: 'c4', data: {} });

  const state = await getJson(base, '/api/state?run_id=r1');
  assert.deepEqual(state.recent_calls.map((c) => [c.call_id, c.outcome]), [
    ['c1', 'completed'],
    ['c2', 'abandoned'],
    ['c3', 'in_progress'],
    ['c4', 'waiting'],
  ]);
  assert.equal(state.recent_calls[0].wait_seconds, 10);
  assert.equal(state.recent_calls[2].wait_seconds, null);
  assert.equal(state.agents.length, 0);
});

test('latest run tie-breaks by insertion order when received times are equal', async () => {
  const db = await createDb(':memory:');
  const insert = 'INSERT INTO runs (run_id, max_occurred_at_ms, first_received_at_ms, last_received_at_ms) VALUES (?, ?, ?, ?)';
  await db.execute(insert, ['first', 1000, 5000, 5000]);
  await db.execute(insert, ['second', 1000, 5000, 5000]);
  assert.deepEqual((await getRuns(db)).map((r) => r.run_id), ['second', 'first']);
  assert.equal((await getState(db, undefined)).run_id, 'second');
  await db.close();
});

test('runs list is newest-activity first with call counts', async (t) => {
  const base = await startServer(t);
  await send(base, 'older', 'call.queued', 0, { call_id: 'c1', data: {} });
  await send(base, 'newer', 'call.queued', 0, { call_id: 'c1', data: {} });
  await send(base, 'newer', 'call.queued', 0, { call_id: 'c2', data: {} });

  const { runs } = await getJson(base, '/api/runs');
  assert.deepEqual(runs.map((r) => r.run_id), ['newer', 'older']);
  assert.equal(runs[0].total_calls, 2);
  assert.equal(runs[0].max_occurred_at_ms, T0);

  const latest = await getJson(base, '/api/state');
  assert.equal(latest.run_id, 'newer');
});
