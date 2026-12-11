function round1(value) {
  return Math.round(value * 10) / 10;
}

export function getStats(db, runId) {
  const rid = typeof runId === 'string' ? runId : '';

  const callRow = db.prepare(`
    SELECT
      COUNT(*) AS total_calls,
      COALESCE(SUM(CASE WHEN answered_at_ms IS NOT NULL THEN 1 ELSE 0 END), 0) AS answered,
      COALESCE(SUM(CASE
        WHEN answered_at_ms IS NULL AND ended_at_ms IS NOT NULL AND end_reason = 'abandoned'
        THEN 1 ELSE 0 END), 0) AS abandoned,
      COALESCE(SUM(CASE
        WHEN answered_at_ms IS NOT NULL AND ended_at_ms IS NULL
        THEN 1 ELSE 0 END), 0) AS in_progress,
      COALESCE(SUM(CASE
        WHEN answered_at_ms IS NULL AND ended_at_ms IS NULL
        THEN 1 ELSE 0 END), 0) AS waiting,
      AVG(CASE
        WHEN answered_at_ms IS NOT NULL AND queued_at_ms IS NOT NULL
          AND answered_at_ms >= queued_at_ms
        THEN (answered_at_ms - queued_at_ms) / 1000.0 END) AS avg_wait_seconds,
      COALESCE(SUM(CASE
        WHEN answered_at_ms IS NOT NULL AND queued_at_ms IS NOT NULL
          AND answered_at_ms >= queued_at_ms
          AND answered_at_ms - queued_at_ms <= 20000
        THEN 1 ELSE 0 END), 0) AS sla_met
    FROM calls
    WHERE run_id = ?
  `).get(rid);

  const agents = { available: 0, on_call: 0, break: 0, offline: 0 };
  const agentRows = db.prepare(`
    SELECT status, COUNT(*) AS n
    FROM agents
    WHERE run_id = ?
    GROUP BY status
  `).all(rid);
  for (const row of agentRows) {
    if (row.status in agents) agents[row.status] = row.n;
  }

  const answered = callRow.answered;
  const abandoned = callRow.abandoned;
  const offered = answered + abandoned;

  return {
    total_calls: callRow.total_calls,
    answered,
    abandoned,
    in_progress: callRow.in_progress,
    waiting: callRow.waiting,
    avg_wait_seconds: callRow.avg_wait_seconds === null ? 0 : round1(callRow.avg_wait_seconds),
    sla_percent: offered === 0 ? 0 : round1((100 * callRow.sla_met) / offered),
    agents,
  };
}

export function getRuns(db) {
  return db.prepare(`
    SELECT
      r.run_id,
      r.max_occurred_at_ms,
      r.last_received_at_ms,
      COUNT(c.call_id) AS total_calls
    FROM runs r
    LEFT JOIN calls c ON c.run_id = r.run_id
    GROUP BY r.run_id
    ORDER BY r.last_received_at_ms DESC, r.rowid DESC
  `).all();
}

function latestRunId(db) {
  const row = db.prepare(`
    SELECT run_id FROM runs ORDER BY last_received_at_ms DESC, rowid DESC LIMIT 1
  `).get();
  return row ? row.run_id : null;
}

function deriveOutcome(call) {
  if (call.ended_at_ms !== null) {
    if (call.answered_at_ms !== null) return 'completed';
    return call.end_reason === 'abandoned' ? 'abandoned' : 'completed';
  }
  return call.answered_at_ms !== null ? 'in_progress' : 'waiting';
}

function waitSeconds(fromMs, toMs) {
  if (fromMs === null || toMs === null || toMs < fromMs) return null;
  return (toMs - fromMs) / 1000;
}

export function getState(db, runId) {
  const rid = typeof runId === 'string' && runId.length > 0 ? runId : latestRunId(db);

  if (!rid) {
    return {
      run_id: null,
      clock_ms: null,
      stats: getStats(db, ''),
      waiting_calls: [],
      agents: [],
      recent_calls: [],
    };
  }

  const runRow = db.prepare('SELECT max_occurred_at_ms FROM runs WHERE run_id = ?').get(rid);
  const clockMs = runRow ? runRow.max_occurred_at_ms : null;

  const waitingCalls = db.prepare(`
    SELECT call_id, from_number, queue, queued_at_ms, agent_id
    FROM calls
    WHERE run_id = ? AND answered_at_ms IS NULL AND ended_at_ms IS NULL
    ORDER BY queued_at_ms IS NULL, queued_at_ms ASC
  `).all(rid).map((call) => ({
    call_id: call.call_id,
    from_number: call.from_number,
    queue: call.queue,
    queued_at_ms: call.queued_at_ms,
    wait_seconds: waitSeconds(call.queued_at_ms, clockMs),
    agent_id: call.agent_id,
  }));

  const agents = db.prepare(`
    SELECT agent_id, name, status, status_at_ms
    FROM agents
    WHERE run_id = ?
    ORDER BY name IS NULL, name ASC, agent_id ASC
  `).all(rid);

  const recentCalls = db.prepare(`
    SELECT call_id, from_number, queue, agent_id,
      queued_at_ms, answered_at_ms, ended_at_ms, end_reason
    FROM calls
    WHERE run_id = ?
    ORDER BY COALESCE(ended_at_ms, answered_at_ms, queued_at_ms, 0) DESC
    LIMIT 20
  `).all(rid).map((call) => ({
    call_id: call.call_id,
    from_number: call.from_number,
    queue: call.queue,
    agent_id: call.agent_id,
    queued_at_ms: call.queued_at_ms,
    answered_at_ms: call.answered_at_ms,
    ended_at_ms: call.ended_at_ms,
    end_reason: call.end_reason,
    outcome: deriveOutcome(call),
    wait_seconds: waitSeconds(call.queued_at_ms, call.answered_at_ms),
  }));

  return {
    run_id: rid,
    clock_ms: clockMs,
    stats: getStats(db, rid),
    waiting_calls: waitingCalls,
    agents,
    recent_calls: recentCalls,
  };
}
