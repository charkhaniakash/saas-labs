# Design

## 1. High-Level Architecture

The application uses a single Express app for webhook ingestion, read APIs and the dashboard.

It supports two execution modes:

- **Local:** Long-running Node.js process using a local SQLite database.
- **Production:** Vercel serverless function using a remote Turso/libSQL database.

Both environments use `@libsql/client`, keeping the database interface consistent.

```text
       Vendor / Simulator
               |
               | POST /webhooks/calls
               | X-Signature: sha256=...
               v
       Express Application
       (src/server.js)
               |
       +-------+------------------+
       |                          |
       v                          v
   webhook.js                  stats.js
   HMAC verification           Read APIs
   Payload validation           /api/stats
   Event deduplication           /api/state
   Event processing              /api/runs
       |                          |
       v                          v
   Database Transaction       Read Queries
       |                          |
       +------------+-------------+
                    |
                    v
              libSQL Client
                    |
             +------+------+
             |             |
             v             v
        Local SQLite     Turso
        (Development)   (Production)

                    |
                    v
             Dashboard UI
           (public/index.html)
                    |
             Polls every 1 sec
                    |
                    v
          /api/runs and /api/state
```

The dashboard polls the APIs approximately every second. If a request fails, it displays a reconnecting state and automatically recovers on the next successful poll.

The Vercel entry point is `api/index.js`, which initializes and caches the Express application and database client per warm function instance. `vercel.json` configures routing and includes the public assets.

## 2. Database Design

The application uses four tables, with records scoped by `run_id` because call and agent identifiers are unique only within a simulator run.

| Table | Primary key | Purpose |
|---|---|---|
| `events` | `(run_id, event_id)` | Stores accepted events and provides event-level deduplication. |
| `runs` | `run_id` | Maintains run metadata and the maximum observed event timestamp. |
| `calls` | `(run_id, call_id)` | Stores the materialized state of each call. |
| `agents` | `(run_id, agent_id)` | Stores the latest known status of each agent. |

### Important fields

- `runs.max_occurred_at_ms`: Simulated clock, advanced only when a newer event timestamp is received.
- `calls`: Queue, answer and end timestamps, end reason, agent ID and caller/queue information.
- `agents`: Latest status, status timestamp and agent name.
- `events`: Original payload and parsed event fields.

The `events` table uses a composite primary key to prevent duplicate event processing.

Indexes support run-scoped event, call and agent lookups.

Schema creation is idempotent. Local SQLite enables WAL mode, while the remote database uses the libSQL client without applying local-file-specific pragmas.

The database layer in `src/db.js` exposes asynchronous query and transaction helpers.

Call and agent tables are projections of the event log. This avoids replaying all historical events whenever the dashboard requests current state.

## 3. Webhook Processing

The webhook endpoint is:

`POST /webhooks/calls`

Processing flow:

1. Express reads the raw request body with a 1 MB limit.
2. The server calculates an HMAC-SHA256 signature over the raw bytes.
3. The signature is compared using constant-time comparison.
4. The payload is parsed and validated.
5. A database transaction inserts the event and updates the relevant projections.
6. The server returns success only after the transaction commits.

### Validation and responses

| Condition | Response |
|---|---|
| Missing or invalid signature | 401 |
| Invalid JSON or required fields | 400 |
| Unknown event type | 200, ignored |
| Duplicate event | 200, duplicate |
| Successfully processed event | 200 |
| Database failure | 500 |

Event insertion uses `INSERT OR IGNORE` with `(run_id, event_id)` as the uniqueness constraint.

A duplicate event does not update call state, agent state or the simulated clock.

## 4. Out-of-Order Event Handling

Events can arrive late, more than once or in a different order from when they occurred. The application uses `occurred_at`, rather than arrival order, to maintain state.

### Call events

For queue, answer and end timestamps, the earliest valid event timestamp is retained.

Conditional SQL upserts ensure that an older event arriving later can update the relevant timestamp and its associated fields.

A call can be created by an answer or end event even if its queue event has not arrived yet. A later queue event can backfill the missing information.

### Agent status

Agent status uses the latest `occurred_at` timestamp.

An older status event cannot overwrite a newer status. When timestamps are equal, the first processed status remains.

A status update without a name does not erase an existing agent name.

### Ringing events

A ringing event only fills a missing agent ID. It does not reopen an ended call or overwrite an existing agent assignment.

### Simulated clock

Each run maintains `max_occurred_at_ms`. It only moves forward, even when older events arrive later.

Waiting times are calculated using this simulated clock rather than the server's actual system time.

## 5. Statistics and State APIs

The application exposes:

- `GET /api/runs`
- `GET /api/stats?run_id=...`
- `GET /api/state?run_id=...`

The statistics implementation uses an aggregate query over calls and a grouped query over agents. The state endpoint reuses the statistics calculation and retrieves the additional dashboard data.

### Call metrics

| Metric | Calculation |
|---|---|
| `total_calls` | Number of distinct call records. |
| `answered` | Calls with an answer timestamp. |
| `abandoned` | Calls ended as abandoned without an answer. |
| `in_progress` | Answered calls without an end timestamp. |
| `waiting` | Calls without an answer or end timestamp. |

### Average wait

Average wait is calculated from answered calls with both queue and answer timestamps.

Negative wait durations and calls without a queue timestamp are excluded.

### SLA

SLA measures the percentage of answered calls that were answered within 20 seconds.

The denominator includes answered and abandoned calls. Calls without a queue timestamp remain in the denominator but cannot qualify as meeting the SLA.

A zero denominator returns `0`, avoiding division errors or `NaN`.

### Dashboard state

`/api/state` additionally returns:

- Waiting calls with their calculated wait times.
- Agents with known statuses.
- The latest 20 calls with derived outcomes.
- The simulated run clock.

An empty or unknown run returns zeroed statistics and empty collections.

## 6. Design Decisions and Trade-offs

### 1. Materialized projections instead of replaying events

Call and agent state is updated during event ingestion. This makes dashboard reads simpler and avoids replaying the entire event history on every request.

The trade-off is additional write complexity and the need to maintain consistency between events and projections.

### 2. libSQL instead of a local-only SQLite driver

The same client supports local SQLite development and remote Turso deployment.

This avoids depending on a local database file that cannot be shared reliably across Vercel serverless instances.

The trade-offs include asynchronous database operations, network latency in production and serialized writes.

### 3. Polling instead of WebSockets or SSE

Polling every second keeps the implementation simple and allows automatic recovery after temporary disconnections.

The trade-off is additional read requests and slightly delayed updates.

### 4. Event timestamps instead of arrival order

Webhook retries and delayed delivery can reorder events.

Using `occurred_at` makes call and agent state more consistent with the actual event timeline.

A semantic duplicate with a different `event_id` is still treated as a distinct event. The timestamp-based update rules determine whether it changes the projection.

## 7. Limitations and Future Improvements

### Not implemented

- Alerting and notifications.
- Authentication and rate limiting for read APIs.
- CI/CD test pipeline.
- Structured logging and error tracking.
- Event retention and automatic cleanup.
- Push-based dashboard updates.

### Known limitations

- Database round trips and serverless cold starts introduce latency.
- The run and event tables can grow without retention policies.
- The dashboard displays only the latest 20 calls.
- Waiting-time display extrapolates the simulated clock using wall time between polls, so finished runs can show increasing display-only wait times.
- Statistics are calculated from run-scoped call and agent data rather than maintained as incremental counters. This is suitable for the assignment's simulator scale but needs optimization for substantially higher throughput.
- The application instance and database client are cached per warm Vercel function instance.

### Scale-out approach

For a system handling 10,000 accounts and 5,000 events per second, I would introduce:

1. A load balancer and tenant-aware webhook authentication.
2. A durable event queue such as Kafka or SQS.
3. Idempotent event consumers using tenant and event identifiers.
4. Partitioned persistent storage for call and event history.
5. Redis for frequently accessed live call and agent state.
6. Incremental statistics instead of repeated aggregate scans.
7. SSE or WebSockets backed by a pub/sub system.
8. Per-tenant rate limits, retention policies, backpressure and observability.

With two additional development days, I would prioritize fixing the finished-run clock display, adding SSE with reconnection, introducing retention for old runs, and setting up CI and structured logging.