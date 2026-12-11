import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createDb } from '../src/db.js';
import { createApp } from '../src/server.js';

const SECRET = 'test-secret';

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
  return { db, base: `http://127.0.0.1:${server.address().port}` };
}

async function post(base, body, signature) {
  const raw = typeof body === 'string' ? body : JSON.stringify(body);
  const res = await fetch(`${base}/webhooks/calls`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-signature': signature ?? sign(raw),
    },
    body: raw,
  });
  return { status: res.status, json: await res.json().catch(() => null) };
}

const at = (seconds) => new Date(Date.parse('2026-01-15T23:50:00.000Z') + seconds * 1000).toISOString();

test('valid event is stored and duplicate delivery is a no-op', async (t) => {
  const { db, base } = await startServer(t);
  const event = {
    event_id: 'r1-e1', run_id: 'r1', type: 'call.queued', occurred_at: at(0),
    call_id: 'r1-c1', data: { from: '+15550001', queue: 'support' },
  };
  assert.equal((await post(base, event)).status, 200);
  const dup = await post(base, event);
  assert.equal(dup.status, 200);
  assert.equal(dup.json.duplicate, true);
  assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM events')).n, 1);
  const call = await db.queryOne('SELECT * FROM calls WHERE call_id = ?', ['r1-c1']);
  assert.equal(call.queued_at_ms, Date.parse(at(0)));
  assert.equal(call.from_number, '+15550001');
});

test('bad signature gets 401 and stores nothing', async (t) => {
  const { db, base } = await startServer(t);
  const event = { event_id: 'r1-e1', run_id: 'r1', type: 'call.queued', occurred_at: at(0), call_id: 'c1', data: {} };
  assert.equal((await post(base, event, 'sha256=' + '0'.repeat(64))).status, 401);
  assert.equal((await post(base, event, undefined)).status, 200);
  assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM events')).n, 1);
});

test('malformed JSON and missing fields get 400', async (t) => {
  const { db, base } = await startServer(t);
  assert.equal((await post(base, '{not json')).status, 400);
  assert.equal((await post(base, { event_id: 'e1', run_id: 'r1', type: 'call.queued', occurred_at: at(0) })).status, 400);
  assert.equal((await post(base, { event_id: 'e2', run_id: 'r1', type: 'call.ended', occurred_at: 'nope', call_id: 'c1', data: { reason: 'completed' } })).status, 400);
  assert.equal((await post(base, { event_id: 'e3', run_id: 'r1', type: 'call.ended', occurred_at: at(0), call_id: 'c1', data: { reason: 'bogus' } })).status, 400);
  assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM events')).n, 0);
});

test('unknown event type gets 200 and is ignored', async (t) => {
  const { db, base } = await startServer(t);
  const res = await post(base, { event_id: 'e1', run_id: 'r1', type: 'call.mystery', occurred_at: at(0), call_id: 'c1' });
  assert.equal(res.status, 200);
  assert.equal(res.json.ignored, true);
  assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM events')).n, 0);
  assert.equal((await db.queryOne('SELECT COUNT(*) AS n FROM runs')).n, 0);
});

test('answered before queued still creates the call and backfills queued', async (t) => {
  const { db, base } = await startServer(t);
  await post(base, { event_id: 'e1', run_id: 'r1', type: 'call.answered', occurred_at: at(10), call_id: 'c1', agent_id: 'a1' });
  let call = await db.queryOne('SELECT * FROM calls WHERE call_id = ?', ['c1']);
  assert.equal(call.answered_at_ms, Date.parse(at(10)));
  assert.equal(call.queued_at_ms, null);

  await post(base, { event_id: 'e2', run_id: 'r1', type: 'call.queued', occurred_at: at(0), call_id: 'c1', data: { from: '+1', queue: 'support' } });
  await post(base, { event_id: 'e3', run_id: 'r1', type: 'call.queued', occurred_at: at(5), call_id: 'c1', data: { from: '+2', queue: 'sales' } });
  call = await db.queryOne('SELECT * FROM calls WHERE call_id = ?', ['c1']);
  assert.equal(call.queued_at_ms, Date.parse(at(0)));
  assert.equal(call.from_number, '+1');
  assert.equal(call.answered_at_ms, Date.parse(at(10)));
});

test('ended before answered, and late ringing does not resurrect the call', async (t) => {
  const { db, base } = await startServer(t);
  await post(base, { event_id: 'e1', run_id: 'r1', type: 'call.ended', occurred_at: at(60), call_id: 'c1', data: { reason: 'completed' } });
  await post(base, { event_id: 'e2', run_id: 'r1', type: 'call.answered', occurred_at: at(10), call_id: 'c1', agent_id: 'a1' });
  await post(base, { event_id: 'e3', run_id: 'r1', type: 'call.ringing', occurred_at: at(70), call_id: 'c1', agent_id: 'a9' });
  const call = await db.queryOne('SELECT * FROM calls WHERE call_id = ?', ['c1']);
  assert.equal(call.ended_at_ms, Date.parse(at(60)));
  assert.equal(call.end_reason, 'completed');
  assert.equal(call.answered_at_ms, Date.parse(at(10)));
  assert.equal(call.agent_id, 'a1');
});

test('agent status follows latest occurred_at, not arrival order', async (t) => {
  const { db, base } = await startServer(t);
  await post(base, { event_id: 'e1', run_id: 'r1', type: 'agent.status_changed', occurred_at: at(20), agent_id: 'a1', data: { status: 'break', name: 'Agent 1' } });
  await post(base, { event_id: 'e2', run_id: 'r1', type: 'agent.status_changed', occurred_at: at(10), agent_id: 'a1', data: { status: 'available', name: 'Agent 1' } });
  let agent = await db.queryOne('SELECT * FROM agents WHERE agent_id = ?', ['a1']);
  assert.equal(agent.status, 'break');
  await post(base, { event_id: 'e3', run_id: 'r1', type: 'agent.status_changed', occurred_at: at(30), agent_id: 'a1', data: { status: 'available' } });
  agent = await db.queryOne('SELECT * FROM agents WHERE agent_id = ?', ['a1']);
  assert.equal(agent.status, 'available');
  assert.equal(agent.name, 'Agent 1');
});

test('earlier semantic duplicates arriving second overwrite timestamp and companion fields', async (t) => {
  const { db, base } = await startServer(t);
  await post(base, { event_id: 'e1', run_id: 'r1', type: 'call.queued', occurred_at: at(10), call_id: 'c1', data: { from: '+late', queue: 'sales' } });
  await post(base, { event_id: 'e2', run_id: 'r1', type: 'call.queued', occurred_at: at(5), call_id: 'c1', data: { from: '+early', queue: 'support' } });
  await post(base, { event_id: 'e3', run_id: 'r1', type: 'call.answered', occurred_at: at(20), call_id: 'c1', agent_id: 'late-agent' });
  await post(base, { event_id: 'e4', run_id: 'r1', type: 'call.answered', occurred_at: at(15), call_id: 'c1', agent_id: 'early-agent' });
  await post(base, { event_id: 'e5', run_id: 'r1', type: 'call.ended', occurred_at: at(90), call_id: 'c1', data: { reason: 'completed' } });
  await post(base, { event_id: 'e6', run_id: 'r1', type: 'call.ended', occurred_at: at(80), call_id: 'c1', data: { reason: 'abandoned' } });
  const call = await db.queryOne('SELECT * FROM calls WHERE call_id = ?', ['c1']);
  assert.equal(call.queued_at_ms, Date.parse(at(5)));
  assert.equal(call.from_number, '+early');
  assert.equal(call.queue, 'support');
  assert.equal(call.answered_at_ms, Date.parse(at(15)));
  assert.equal(call.agent_id, 'early-agent');
  assert.equal(call.ended_at_ms, Date.parse(at(80)));
  assert.equal(call.end_reason, 'abandoned');
});

test('oversized body returns a JSON 413, not an HTML error page', async (t) => {
  const { base } = await startServer(t);
  const raw = 'x'.repeat(1024 * 1024 + 1);
  const res = await fetch(`${base}/webhooks/calls`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-signature': sign(raw) },
    body: raw,
  });
  assert.equal(res.status, 413);
  const json = await res.json();
  assert.equal(typeof json.error, 'string');
});

test('run clock tracks max occurred_at in the run', async (t) => {
  const { db, base } = await startServer(t);
  await post(base, { event_id: 'e1', run_id: 'r1', type: 'call.queued', occurred_at: at(30), call_id: 'c1', data: {} });
  await post(base, { event_id: 'e2', run_id: 'r1', type: 'call.queued', occurred_at: at(10), call_id: 'c2', data: {} });
  const run = await db.queryOne('SELECT * FROM runs WHERE run_id = ?', ['r1']);
  assert.equal(run.max_occurred_at_ms, Date.parse(at(30)));
});
