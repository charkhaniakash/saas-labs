## Prerequisites

- **Node.js 22 or newer**
- **npm** (included with Node.js)
- No database server, Turso account, or external service is required for local development. The application uses a local SQLite-compatible database by default.

## Setup and run

Run these commands from a clean machine:

```bash
git clone <your-repository-url>
cd saas-labs
npm ci
cp .env.example .env
npm start
```

The server starts at `http://localhost:3000` by default.

The committed `.env.example` must contain safe local defaults, including a development-only `WEBHOOK_SECRET`. For example:

```env
PORT=3000
WEBHOOK_SECRET=local-development-secret
DATABASE_PATH=data/app.db
```

The local secret is only for development and simulator testing. Never use it in production. The application automatically loads `.env`.

For development with automatic restarts:

```bash
npm run dev
```

## Environment variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `PORT` | No | `3000` | HTTP server port |
| `WEBHOOK_SECRET` | Yes | — | Shared secret used to verify webhook HMAC signatures |
| `DATABASE_PATH` | No | `data/app.db` | Local SQLite-compatible database file |
| `TURSO_DATABASE_URL` | No | — | Remote Turso/libSQL database URL. When set, remote storage is used instead of the local database |
| `TURSO_AUTH_TOKEN` | With Turso | — | Authentication token for the remote database |

For local development, only the values in `.env.example` are needed. No external database account is required.

## Local URLs

With the default port:

| Service | URL |
|---|---|
| Dashboard | http://localhost:3000/ |
| Webhook endpoint | http://localhost:3000/webhooks/calls |
| Stats endpoint | http://localhost:3000/api/stats?run_id=<run_id> |
| Dashboard state | http://localhost:3000/api/state?run_id=<run_id> |
| Runs list | http://localhost:3000/api/runs |
| Health check | http://localhost:3000/health |

## Tests

Run the automated test suite:

```bash
npm test
```

The tests use Node.js's built-in test runner and in-memory libSQL databases. They do not require a running server, Turso credentials, or external services.

## Running the simulator

The simulator requires Node.js 18 or newer and has no separate installation step.

List available checks:

```bash
node simulator/sim.mjs --list
```

Run the clean pack against the local server:

```bash
node simulator/sim.mjs --url http://localhost:3000/webhooks/calls --secret local-development-secret --pack clean
```

Run the messy pack:

```bash
node simulator/sim.mjs --url http://localhost:3000/webhooks/calls --secret local-development-secret --pack messy
```

Run all checks at a slower rate to watch the dashboard update:

```bash
node simulator/sim.mjs --url http://localhost:3000/webhooks/calls --secret local-development-secret --pack all --rate 3
```

The simulator prints a JSON report and a pass/fail verdict for each check. It exits with a non-zero status if any check fails.

Other supported options include `--check <name>`, `--seed <n>`, `--dry-run`, and `--stats-url <url>`.

## Deployment

The production application is deployed on Vercel:

- Dashboard: https://saas-labs-pi.vercel.app/
- Webhook: https://saas-labs-pi.vercel.app/webhooks/calls
- Stats: https://saas-labs-pi.vercel.app/api/stats

Production uses Turso/libSQL because Vercel serverless instances do not provide durable, shared local filesystem storage. The local setup does not depend on Turso.

## Time spent

**Time spent:** Replace this with the actual total time spent on the assignment, including implementation, testing, debugging, and deployment. Be accurate if the work exceeded the two-hour time-box.