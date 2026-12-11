import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createDb } from '../src/db.js';
import { createApp } from '../src/server.js';

const SECRET = 'test-secret';
const T0 = Date.parse('2026-01-15T23:50:00.000Z');
const at = (ms) => new Date(T0 + ms).toISOString();
const ZEROS = {
  total_calls: 0, answered: 0, abandoned: 0, in_progress: 0, waiting: 0,
  avg_wait_seconds: 0, sla_percent: 0,
  agents: { available: 0, on_call: 0, break: 0, offline: 0 },
};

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
  return body;
}

async function getStats(base, runId) {
  const url = runId === undefined ? `${base}/api/stats` : `${base}/api/stats?run_id=${runId}`;
  const res = await fetch(url);
  assert.equal(res.status, 200);
  return res.json();
}

test('empty run returns all zeros', async (t) => {
  const base = await startServer(t);
  assert.deepEqual(await getStats(base, 'never-seen'), ZEROS);
  assert.deepEqual(await getStats(base, undefined), ZEROS);
});

test('metric definitions incl. missing queued, SLA boundary, unannounced agent', async (t) => {
  const base = await startServer(t);
  const run = 'run-a';

  await send(base, run, 'call.queued', 0, { call_id: 'c1', data: { from: '+1', queue: 'support' } });
  await send(base, run, 'call.answered', 10000, { call_id: 'c1', agent_id: 'a1' });
  await send(base, run, 'call.ended', 60000, { call_id: 'c1', data: { reason: 'completed' } });

  await send(base, run, 'call.queued', 0, { call_id: 'c2', data: {} });
  await send(base, run, 'call.answered', 25000, { call_id: 'c2', agent_id: 'a1' });

  await send(base, run, 'call.queued', 0, { call_id: 'c3', data: {} });
  await send(base, run, 'call.ended', 5000, { call_id: 'c3', data: { reason: 'abandoned' } });

  await send(base, run, 'call.queued', 0, { call_id: 'c4', data: {} });

  await send(base, run, 'call.answered', 8000, { call_id: 'c5', agent_id: 'a-unannounced' });

  await send(base, run, 'call.ended', 3000, { call_id: 'c6', data: { reason: 'abandoned' } });

  await send(base, run, 'call.ended', 90000, { call_id: 'c7', data: { reason: 'completed' } });
  await send(base, run, 'call.queued', 0, { call_id: 'c7', data: {} });
  const c7Answer = await send(base, run, 'call.answered', 20000, { call_id: 'c7', agent_id: 'a2' });
  await send(base, run, 'call.queued', 0, { call_id: 'c8', data: {} });
  await send(base, run, 'call.answered', 20001, { call_id: 'c8', agent_id: 'a2' });

  const dupBody = c7Answer;
  const dupRes = await fetch(`${base}/webhooks/calls`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': sign(dupBody) },
    body: dupBody,
  });
  assert.equal(dupRes.status, 200);

  await send(base, run, 'agent.status_changed', 30000, { agent_id: 'a1', data: { status: 'on_call', name: 'Agent 1' } });
  await send(base, run, 'agent.status_changed', 20000, { agent_id: 'a1', data: { status: 'break', name: 'Agent 1' } });
  await send(base, run, 'agent.status_changed', 0, { agent_id: 'a2', data: { status: 'break', name: 'Agent 2' } });
  await send(base, run, 'agent.status_changed', 1000, { agent_id: 'a3', data: { status: 'offline', name: 'Agent 3' } });
  await send(base, run, 'agent.status_changed', 2000, { agent_id: 'a3', data: { status: 'available', name: 'Agent 3' } });
  await send(base, run, 'agent.status_changed', 0, { agent_id: 'a4', data: { status: 'offline', name: 'Agent 4' } });

  assert.deepEqual(await getStats(base, run), {
    total_calls: 8,
    answered: 5,
    abandoned: 2,
    in_progress: 3,
    waiting: 1,
    avg_wait_seconds: 18.8,
    sla_percent: 28.6,
    agents: { available: 1, on_call: 1, break: 1, offline: 1 },
  });
});

test('answered then ended abandoned is not counted as abandoned', async (t) => {
  const base = await startServer(t);
  await send(base, 'run-b', 'call.queued', 0, { call_id: 'c1', data: {} });
  await send(base, 'run-b', 'call.answered', 5000, { call_id: 'c1', agent_id: 'a1' });
  await send(base, 'run-b', 'call.ended', 10000, { call_id: 'c1', data: { reason: 'abandoned' } });
  const stats = await getStats(base, 'run-b');
  assert.equal(stats.total_calls, 1);
  assert.equal(stats.answered, 1);
  assert.equal(stats.abandoned, 0);
  assert.equal(stats.in_progress, 0);
  assert.equal(stats.sla_percent, 100);
});

test('runs are isolated even when ids collide', async (t) => {
  const base = await startServer(t);
  await send(base, 'run-x', 'call.queued', 0, { call_id: 'c1', data: {} });
  await send(base, 'run-y', 'call.queued', 0, { call_id: 'c1', data: {} });
  await send(base, 'run-y', 'call.queued', 0, { call_id: 'c2', data: {} });
  assert.equal((await getStats(base, 'run-x')).total_calls, 1);
  assert.equal((await getStats(base, 'run-y')).total_calls, 2);
});

test('no answered calls: avg and sla are zero, not NaN', async (t) => {
  const base = await startServer(t);
  await send(base, 'run-c', 'call.queued', 0, { call_id: 'c1', data: {} });
  await send(base, 'run-c', 'call.ended', 4000, { call_id: 'c1', data: { reason: 'abandoned' } });
  const stats = await getStats(base, 'run-c');
  assert.equal(stats.avg_wait_seconds, 0);
  assert.equal(stats.sla_percent, 0);
  assert.equal(stats.abandoned, 1);
});
