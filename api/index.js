import { createDbFromEnv } from '../src/db.js';
import { createApp } from '../src/server.js';

let appPromise = null;

async function getApp() {
  const db = await createDbFromEnv();
  return createApp(db, process.env.WEBHOOK_SECRET);
}

export default async function handler(req, res) {
  if (!appPromise) {
    appPromise = getApp();
  }
  try {
    const app = await appPromise;
    return app(req, res);
  } catch (err) {
    appPromise = null;
    throw err;
  }
}
