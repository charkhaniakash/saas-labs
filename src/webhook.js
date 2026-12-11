import { createHmac, timingSafeEqual } from 'node:crypto';

const CALL_TYPES = new Set(['call.queued', 'call.ringing', 'call.answered', 'call.ended']);
const AGENT_STATUSES = new Set(['available', 'on_call', 'break', 'offline']);
const END_REASONS = new Set(['completed', 'abandoned']);

function isNonEmptyString(value) {
  return typeof value === 'string' && value.length > 0;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function optionalString(value) {
  return typeof value === 'string' ? value : null;
}

export function verifySignature(rawBody, signatureHeader, secret) {
  if (!secret || !isNonEmptyString(signatureHeader)) return false;
  if (!signatureHeader.startsWith('sha256=')) return false;
  const hex = signatureHeader.slice('sha256='.length);
  if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
  const expected = createHmac('sha256', secret).update(rawBody).digest();
  const provided = Buffer.from(hex, 'hex');
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

export function validateEvent(event) {
  if (!isPlainObject(event)) return null;
  if (!isNonEmptyString(event.event_id)) return null;
  if (!isNonEmptyString(event.run_id)) return null;
  if (!isNonEmptyString(event.type)) return null;
  if (typeof event.occurred_at !== 'string') return null;
  const occurredAtMs = Date.parse(event.occurred_at);
  if (!Number.isFinite(occurredAtMs)) return null;

  const normalized = {
    event_id: event.event_id,
    run_id: event.run_id,
    type: event.type,
    occurred_at_ms: occurredAtMs,
    call_id: optionalString(event.call_id),
    agent_id: optionalString(event.agent_id),
    data: {},
  };

  if (!CALL_TYPES.has(event.type) && event.type !== 'agent.status_changed') {
    return { ...normalized, unknown: true };
  }

  const data = event.data ?? {};
  if (!isPlainObject(data)) return null;
  normalized.data = data;

  if (event.type === 'agent.status_changed') {
    if (!isNonEmptyString(event.agent_id)) return null;
    if (!AGENT_STATUSES.has(data.status)) return null;
  } else {
    if (!isNonEmptyString(event.call_id)) return null;
    if (event.type === 'call.ringing' || event.type === 'call.answered') {
      if (!isNonEmptyString(event.agent_id)) return null;
    }
    if (event.type === 'call.ended' && !END_REASONS.has(data.reason)) return null;
  }

  return normalized;
}

function prepareStatements(db) {
  return {
    insertEvent: db.prepare(`
      INSERT OR IGNORE INTO events
        (run_id, event_id, type, occurred_at_ms, call_id, agent_id, payload, received_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `),
    upsertRun: db.prepare(`
      INSERT INTO runs (run_id, max_occurred_at_ms, first_received_at_ms, last_received_at_ms)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (run_id) DO UPDATE SET
        max_occurred_at_ms = MAX(runs.max_occurred_at_ms, excluded.max_occurred_at_ms),
        last_received_at_ms = excluded.last_received_at_ms
    `),
    upsertQueued: db.prepare(`
      INSERT INTO calls (run_id, call_id, queued_at_ms, from_number, queue)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (run_id, call_id) DO UPDATE SET
        queued_at_ms = CASE
          WHEN calls.queued_at_ms IS NULL OR excluded.queued_at_ms < calls.queued_at_ms
          THEN excluded.queued_at_ms ELSE calls.queued_at_ms END,
        from_number = CASE
          WHEN calls.queued_at_ms IS NULL OR excluded.queued_at_ms < calls.queued_at_ms
          THEN excluded.from_number ELSE calls.from_number END,
        queue = CASE
          WHEN calls.queued_at_ms IS NULL OR excluded.queued_at_ms < calls.queued_at_ms
          THEN excluded.queue ELSE calls.queue END
    `),
    upsertAnswered: db.prepare(`
      INSERT INTO calls (run_id, call_id, answered_at_ms, agent_id)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (run_id, call_id) DO UPDATE SET
        answered_at_ms = CASE
          WHEN calls.answered_at_ms IS NULL OR excluded.answered_at_ms < calls.answered_at_ms
          THEN excluded.answered_at_ms ELSE calls.answered_at_ms END,
        agent_id = CASE
          WHEN calls.answered_at_ms IS NULL OR excluded.answered_at_ms < calls.answered_at_ms
          THEN excluded.agent_id ELSE calls.agent_id END
    `),
    upsertEnded: db.prepare(`
      INSERT INTO calls (run_id, call_id, ended_at_ms, end_reason)
      VALUES (?, ?, ?, ?)
      ON CONFLICT (run_id, call_id) DO UPDATE SET
        ended_at_ms = CASE
          WHEN calls.ended_at_ms IS NULL OR excluded.ended_at_ms < calls.ended_at_ms
          THEN excluded.ended_at_ms ELSE calls.ended_at_ms END,
        end_reason = CASE
          WHEN calls.ended_at_ms IS NULL OR excluded.ended_at_ms < calls.ended_at_ms
          THEN excluded.end_reason ELSE calls.end_reason END
    `),
    upsertRinging: db.prepare(`
      INSERT INTO calls (run_id, call_id, agent_id)
      VALUES (?, ?, ?)
      ON CONFLICT (run_id, call_id) DO UPDATE SET
        agent_id = COALESCE(calls.agent_id, excluded.agent_id)
    `),
    upsertAgentStatus: db.prepare(`
      INSERT INTO agents (run_id, agent_id, status, status_at_ms, name)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (run_id, agent_id) DO UPDATE SET
        status = excluded.status,
        status_at_ms = excluded.status_at_ms,
        name = COALESCE(excluded.name, agents.name)
      WHERE excluded.status_at_ms > agents.status_at_ms
    `),
  };
}

function createApplyTransaction(db, stmts) {
  return db.transaction((event, payload, receivedAtMs) => {
    const inserted = stmts.insertEvent.run(
      event.run_id,
      event.event_id,
      event.type,
      event.occurred_at_ms,
      event.call_id,
      event.agent_id,
      payload,
      receivedAtMs,
    );
    if (inserted.changes === 0) return 'duplicate';

    stmts.upsertRun.run(event.run_id, event.occurred_at_ms, receivedAtMs, receivedAtMs);

    if (event.type === 'call.queued') {
      stmts.upsertQueued.run(
        event.run_id,
        event.call_id,
        event.occurred_at_ms,
        optionalString(event.data.from),
        optionalString(event.data.queue),
      );
    } else if (event.type === 'call.answered') {
      stmts.upsertAnswered.run(event.run_id, event.call_id, event.occurred_at_ms, event.agent_id);
    } else if (event.type === 'call.ended') {
      stmts.upsertEnded.run(event.run_id, event.call_id, event.occurred_at_ms, event.data.reason);
    } else if (event.type === 'call.ringing') {
      stmts.upsertRinging.run(event.run_id, event.call_id, event.agent_id);
    } else if (event.type === 'agent.status_changed') {
      stmts.upsertAgentStatus.run(
        event.run_id,
        event.agent_id,
        event.data.status,
        event.occurred_at_ms,
        optionalString(event.data.name),
      );
    }

    return 'stored';
  });
}

export function createWebhookHandler(db, secret) {
  const applyTransaction = createApplyTransaction(db, prepareStatements(db));

  return (req, res) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);

    if (!verifySignature(rawBody, req.get('X-Signature'), secret)) {
      return res.status(401).json({ error: 'invalid signature' });
    }

    const payload = rawBody.toString('utf8');
    let parsed;
    try {
      parsed = JSON.parse(payload);
    } catch {
      return res.status(400).json({ error: 'invalid json' });
    }

    const event = validateEvent(parsed);
    if (!event) {
      return res.status(400).json({ error: 'malformed event' });
    }

    if (event.unknown) {
      return res.status(200).json({ ok: true, ignored: true });
    }

    try {
      const result = applyTransaction(event, payload, Date.now());
      return res.status(200).json({ ok: true, duplicate: result === 'duplicate' });
    } catch (err) {
      console.error('Failed to store webhook event:', err);
      return res.status(500).json({ error: 'internal error' });
    }
  };
}
