#!/usr/bin/env node
import path from 'node:path';
import express from 'express';
import { config, APP_DIR } from './config.js';
import { api } from './routes.js';
import { listRepos } from './repos.js';
import { snapshot, record } from './audit.js';

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '5mb' }));

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);
const boundToLoopback = LOOPBACK.has(config.host);

/**
 * The portal can run git, gh and Claude in your repos, so:
 *  - when bound to localhost, refuse requests whose Host header isn't localhost (DNS rebinding);
 *  - require a custom header on every non-GET API call, which a cross-site page cannot send.
 */
app.use('/api', (req, res, next) => {
  const host = (req.headers.host || '').replace(/:\d+$/, '');
  if (boundToLoopback && !LOOPBACK.has(host)) return res.status(403).json({ error: 'Forbidden host' });
  if (req.method !== 'GET' && req.headers['x-portal'] !== '1') return res.status(403).json({ error: 'Missing X-Portal header' });
  next();
});

app.use('/api', api());
app.use(express.static(path.join(APP_DIR, 'public')));

app.use((err, _req, res, _next) => {
  const status = err.status || 500;
  if (status >= 500 && !err.transactionId) console.error(err);
  res.status(status).json({ error: err.message, transactionId: err.transactionId, blocked: !!err.blocked });
});

/** Periodic snapshots give a timeline of every repo's status/branches even when changes happen outside the portal. */
let timer;
function scheduleSnapshots() {
  clearTimeout(timer);
  const mins = Number(config.settings.snapshotIntervalMinutes);
  if (!mins || mins <= 0) return;
  timer = setTimeout(async () => {
    for (const r of listRepos()) await snapshot(r.name, r.path, 'scheduled');
    scheduleSnapshots();
  }, mins * 60_000);
}

app.listen(config.port, config.host, () => {
  record({ kind: 'system', action: 'server.start', params: { rootDir: config.rootDir, port: config.port }, status: 'ok' });
  console.log(`Claude Repo Manager running at http://${config.host === '0.0.0.0' ? 'localhost' : config.host}:${config.port}`);
  console.log(config.rootDir ? `Repo root: ${config.rootDir} (${listRepos().length} repos)` : 'No repo root set yet - choose one in the UI or pass --root <dir>.');
  console.log(`Data dir:  ${config.dataDir}`);
  if (!boundToLoopback) console.warn('WARNING: bound to a non-loopback interface. Anyone who can reach this port can run git/gh/claude on this machine.');
  scheduleSnapshots();
});
