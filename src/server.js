import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { createDb } from './db.js';

try {
  process.loadEnvFile();
} catch {
}

const publicDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.static(publicDir));
  app.get('/health', (req, res) => {
    res.json({ ok: true });
  });
  return app;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  createDb(process.env.DATABASE_PATH || 'data/app.db');
  const app = createApp();
  app.listen(port, '0.0.0.0', () => {
    console.log(`Dashboard: http://localhost:${port}/`);
    console.log(`Health:    http://localhost:${port}/health`);
  });
}
