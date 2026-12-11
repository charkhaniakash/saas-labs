import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createDb } from './db.js';
import { createWebhookHandler } from './webhook.js';
import { getRuns, getState, getStats } from './stats.js';

try {
  process.loadEnvFile();
} catch {
}

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp(db, secret) {
  const app = express();
  app.disable('x-powered-by');
  app.post('/webhooks/calls', express.raw({ type: '*/*', limit: '1mb' }), createWebhookHandler(db, secret));
  app.get('/api/stats', (req, res) => {
    res.json(getStats(db, req.query.run_id));
  });
  app.get('/api/runs', (req, res) => {
    res.json({ runs: getRuns(db) });
  });
  app.get('/api/state', (req, res) => {
    res.json(getState(db, req.query.run_id));
  });
  app.use(express.static(publicDir));
  app.get('/health', (req, res) => {
    res.json({ ok: true });
  });
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const db = createDb(process.env.DATABASE_PATH || 'data/app.db');
  const app = createApp(db, process.env.WEBHOOK_SECRET);
  app.listen(port, '0.0.0.0', () => {
    console.log(`Dashboard: http://localhost:${port}/`);
    console.log(`Webhook:   http://localhost:${port}/webhooks/calls`);
    console.log(`Health:    http://localhost:${port}/health`);
  });
}
