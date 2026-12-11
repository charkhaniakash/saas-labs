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
