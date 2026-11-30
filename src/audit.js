import crypto from 'node:crypto';
import { db, now } from './db.js';
import { run, HttpError } from './exec.js';
import * as git from './git.js';

const MAX_STORED_OUTPUT = 200_000;
const clip = (s) => (s && s.length > MAX_STORED_OUTPUT ? s.slice(0, MAX_STORED_OUTPUT) + '\n…[truncated]' : s || null);

const quote = (a) => (/[\s"'`$]/.test(a) ? JSON.stringify(a) : a);
export const commandLine = (cmd, args) => [cmd.split(/[\\/]/).pop(), ...args.map(quote)].join(' ');

const insertTx = db.prepare(`
  INSERT INTO transactions (ts, repo, kind, action, command, params, status, duration_ms, output, error, branch, head, snapshot_id, ref_id)
  VALUES (:ts, :repo, :kind, :action, :command, :params, :status, :duration_ms, :output, :error, :branch, :head, :snapshot_id, :ref_id)`);

/** Write one row to the transaction log and return its id. */
export function record({ repo = null, kind, action, command = null, params = null, status, durationMs = null, output = null, error = null, branch = null, head = null, snapshotId = null, refId = null }) {
  const r = insertTx.run({
    ts: now(),
    repo,
    kind,
    action,
    command,
    params: params == null ? null : JSON.stringify(params),
    status,
    duration_ms: durationMs,
    output: clip(output),
    error: clip(error),
    branch,
    head,
    snapshot_id: snapshotId,
    ref_id: refId,
  });
  return Number(r.lastInsertRowid);
}

export function updateRecord(id, fields) {
  const cols = Object.keys(fields);
  if (!cols.length) return;
  const map = { durationMs: 'duration_ms', snapshotId: 'snapshot_id', refId: 'ref_id' };
  const set = cols.map((c) => `${map[c] || c} = :${c}`).join(', ');
  const vals = Object.fromEntries(cols.map((c) => [c, c === 'output' || c === 'error' ? clip(fields[c]) : fields[c]]));
  db.prepare(`UPDATE transactions SET ${set} WHERE id = :id`).run({ ...vals, id });
}

/** Record that a rule prevented an action, then throw a 409 the UI can show. */
export function blocked({ repo, kind, action, params, reason }) {
  const id = record({ repo, kind, action, params, status: 'blocked', error: reason });
  throw new HttpError(409, reason, { transactionId: id, blocked: true });
}

/**
 * Capture repo status + branches. Stored only when something changed since the
 * last snapshot (unless force), so the snapshot table is a timeline of states.
 */
export async function snapshot(repo, repoPath, reason, { force = false } = {}) {
  let st, br;
  try {
    [st, br] = await Promise.all([git.status(repoPath), git.branches(repoPath)]);
  } catch {
    return null;
  }
  const branchesCompact = {
    local: br.local.map(({ name, sha, upstream, ahead, behind, gone, current }) => ({ name, sha, upstream, ahead, behind, gone, current })),
    remote: br.remote.map(({ name, sha }) => ({ name, sha })),
  };
  const statusCompact = {
    branch: st.branch,
    oid: st.oid,
    upstream: st.upstream,
    ahead: st.ahead,
    behind: st.behind,
    operation: st.operation,
    files: st.files.map(({ path, x, y, conflict }) => ({ path, x, y, conflict: !!conflict })),
  };
  const hash = crypto.createHash('sha1').update(JSON.stringify([statusCompact, branchesCompact])).digest('hex');
  const last = db.prepare('SELECT id, hash FROM snapshots WHERE repo = ? ORDER BY id DESC LIMIT 1').get(repo);
  const info = { branch: st.branch, head: st.oid };
  if (!force && last && last.hash === hash) return { id: last.id, ...info, unchanged: true };
  const r = db
    .prepare(
      `INSERT INTO snapshots (ts, repo, reason, branch, head, upstream, ahead, behind, dirty_count, status_json, branches_json, hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(now(), repo, reason, st.branch, st.oid, st.upstream, st.ahead, st.behind, st.files.length, JSON.stringify(statusCompact), JSON.stringify(branchesCompact), hash);
  return { id: Number(r.lastInsertRowid), ...info };
}

/**
 * Run a mutating command in a repo, log it (with a post-action snapshot) and
 * return the result. Throws HttpError (carrying the transaction id) on failure.
 */
export async function audited({ repo, repoPath, kind, action, cmd, args, params, input, okCodes = [0], timeoutMs }) {
  const res = await run(cmd, args, { cwd: repoPath, input, timeoutMs });
  const ok = okCodes.includes(res.code);
  const snap = repoPath ? await snapshot(repo, repoPath, `${kind}:${action}`) : null;
  const id = record({
    repo,
    kind,
    action,
    command: commandLine(cmd, args),
    params,
    status: ok ? 'ok' : 'error',
    durationMs: res.durationMs,
    output: [res.stdout, res.stderr].filter(Boolean).join('\n'),
    error: ok ? null : (res.stderr || res.stdout || `exit code ${res.code}`).trim(),
    branch: snap?.branch,
    head: snap?.head,
    snapshotId: snap?.id,
  });
  if (!ok) throw new HttpError(500, (res.stderr || res.stdout || `${action} failed`).trim(), { transactionId: id });
  return { ...res, transactionId: id };
}

/* ---------------- queries ---------------- */

export function queryTransactions({ repo, kind, status, q, before, limit = 100 } = {}) {
  const where = [];
  const p = {};
  if (repo) (where.push('repo = :repo'), (p.repo = repo));
  if (kind) (where.push('kind = :kind'), (p.kind = kind));
  if (status) (where.push('status = :status'), (p.status = status));
  if (before) (where.push('id < :before'), (p.before = Number(before)));
  if (q) (where.push('(action LIKE :q OR command LIKE :q OR params LIKE :q OR error LIKE :q OR output LIKE :q)'), (p.q = `%${q}%`));
  const sql = `SELECT id, ts, repo, kind, action, command, params, status, duration_ms, error, branch, head, snapshot_id, ref_id
               FROM transactions ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
               ORDER BY id DESC LIMIT ${Math.min(Number(limit) || 100, 1000)}`;
  return db.prepare(sql).all(p).map(parseParams);
}

export function getTransaction(id) {
  const t = db.prepare('SELECT * FROM transactions WHERE id = ?').get(Number(id));
  if (!t) throw new HttpError(404, 'Transaction not found');
  parseParams(t);
  if (t.snapshot_id) t.snapshot = getSnapshot(t.snapshot_id);
  return t;
}

function parseParams(t) {
  if (t.params) {
    try {
      t.params = JSON.parse(t.params);
    } catch {
      /* keep raw */
    }
  }
  return t;
}

export function listSnapshots(repo, { limit = 100, before } = {}) {
  return db
    .prepare(
      `SELECT id, ts, repo, reason, branch, head, upstream, ahead, behind, dirty_count FROM snapshots
       WHERE repo = ? ${before ? 'AND id < ' + Number(before) : ''} ORDER BY id DESC LIMIT ?`
    )
    .all(repo, Math.min(Number(limit) || 100, 1000));
}

export function getSnapshot(id) {
  const s = db.prepare('SELECT * FROM snapshots WHERE id = ?').get(Number(id));
  if (!s) return null;
  s.status = JSON.parse(s.status_json);
  s.branches = JSON.parse(s.branches_json);
  delete s.status_json;
  delete s.branches_json;
  return s;
}
