import crypto from 'node:crypto';
import spawn from 'cross-spawn';
import { config } from './config.js';
import { db, now } from './db.js';
import { killTree, resolveBinary, HttpError } from './exec.js';
import { record, updateRecord, snapshot, commandLine } from './audit.js';
import * as git from './git.js';

/** In-memory state for runs started by this server process. */
const live = new Map(); // runId -> { listeners:Set<fn>, child, seq, done }

const insertEvent = db.prepare('INSERT INTO claude_events (run_id, seq, ts, event) VALUES (?, ?, ?, ?)');

function emit(runId, event) {
  const st = live.get(runId);
  const seq = st ? st.seq++ : 0;
  const ts = now();
  insertEvent.run(runId, seq, ts, JSON.stringify(event));
  if (st) for (const fn of st.listeners) fn({ seq, ts, event });
}

export function startRun({ repo, repoPath, rules, prompt, sessionId, permissionMode, model }) {
  if (!prompt || !prompt.trim()) throw new HttpError(400, 'Prompt is required');
  if (sessionId && !/^[0-9a-f-]{8,64}$/i.test(sessionId)) throw new HttpError(400, 'Invalid session id');
  for (const r of live.values()) {
    if (!r.done && r.repo === repo) throw new HttpError(409, 'Claude is already running in this repo. Stop it or wait for it to finish.');
  }

  const c = rules.claude;
  const mode = permissionMode || c.permissionMode;
  const useModel = model || c.model;
  const args = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', mode];
  if (sessionId) args.push('--resume', sessionId);
  if (useModel) args.push('--model', useModel);
  if (c.allowedTools?.length) args.push('--allowedTools', c.allowedTools.join(','));
  if (c.disallowedTools?.length) args.push('--disallowedTools', c.disallowedTools.join(','));
  if (c.appendSystemPrompt) args.push('--append-system-prompt', String(c.appendSystemPrompt).replace(/\s*\n\s*/g, ' '));

  const runId = crypto.randomUUID();
  const bin = resolveBinary(config.settings.claudeBin);
  const startedAt = Date.now();

  const txId = record({
    repo,
    kind: 'claude',
    action: sessionId ? 'session.resume' : 'session.start',
    command: commandLine(bin, args),
    params: { prompt, sessionId: sessionId || null, permissionMode: mode, model: useModel || null },
    status: 'running',
    refId: runId,
  });
  db.prepare(
    `INSERT INTO claude_runs (id, repo, session_id, resumed_from, prompt, permission_mode, model, started, status, transaction_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?)`
  ).run(runId, repo, sessionId || null, sessionId || null, prompt, mode, useModel || null, now(), txId);

  const state = { repo, listeners: new Set(), child: null, seq: 0, done: false };
  live.set(runId, state);

  (async () => {
    const before = await git.summary(repoPath);
    db.prepare('UPDATE claude_runs SET head_before = ? WHERE id = ?').run(before.oid || null, runId);
    await snapshot(repo, repoPath, 'claude:before');

    const env = { ...process.env };
    delete env.CLAUDECODE; // allow launching from inside a Claude Code session
    delete env.CLAUDE_CODE_ENTRYPOINT;
    const child = spawn(bin, args, { cwd: repoPath, env, windowsHide: true });
    state.child = child;
    let buf = '';
    let stderr = '';
    let result = null;
    let sid = sessionId || null;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          ev = { type: 'raw', text: line };
        }
        if (ev.session_id && ev.session_id !== sid) {
          sid = ev.session_id;
          db.prepare('UPDATE claude_runs SET session_id = ? WHERE id = ?').run(sid, runId);
        }
        if (ev.type === 'result') result = ev;
        emit(runId, ev);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      stderr += d;
      emit(runId, { type: 'stderr', text: d });
    });
    child.on('error', (err) => {
      stderr += err.message;
      emit(runId, { type: 'stderr', text: err.message });
    });
    child.on('close', async (code) => {
      const stopped = state.stopped;
      const status = stopped ? 'stopped' : code === 0 && !result?.is_error ? 'ok' : 'error';
      const after = await git.summary(repoPath);
      const snap = await snapshot(repo, repoPath, 'claude:after');
      db.prepare(
        `UPDATE claude_runs SET ended = ?, status = ?, result = ?, cost_usd = ?, num_turns = ?, head_after = ? WHERE id = ?`
      ).run(now(), status, result?.result ?? (stderr.trim() || null), result?.total_cost_usd ?? null, result?.num_turns ?? null, after.oid || null, runId);
      updateRecord(txId, {
        status,
        durationMs: Date.now() - startedAt,
        output: result?.result ?? null,
        error: status === 'ok' ? null : stderr.trim() || result?.result || (stopped ? 'Stopped by user' : `exit code ${code}`),
        branch: snap?.branch ?? after.branch ?? null,
        head: snap?.head ?? after.oid ?? null,
        snapshotId: snap?.id ?? null,
        params: JSON.stringify({
          prompt,
          sessionId: sid,
          resumedFrom: sessionId || null,
          permissionMode: mode,
          model: useModel || null,
          costUsd: result?.total_cost_usd ?? null,
          turns: result?.num_turns ?? null,
          headBefore: before.oid || null,
          headAfter: after.oid || null,
          changesAfter: after.changes,
          permissionDenials: result?.permission_denials?.length ? result.permission_denials : undefined,
        }),
      });
      emit(runId, { type: 'portal_done', status, code, sessionId: sid, transactionId: txId, snapshotId: snap?.id });
      state.done = true;
      for (const fn of state.listeners) fn(null);
      setTimeout(() => live.delete(runId), 60_000);
    });
    child.stdin.end(prompt);
  })().catch((err) => {
    emit(runId, { type: 'stderr', text: String(err.message) });
    updateRecord(txId, { status: 'error', error: err.message });
    db.prepare(`UPDATE claude_runs SET status = 'error', ended = ? WHERE id = ?`).run(now(), runId);
    state.done = true;
    for (const fn of state.listeners) fn(null);
  });

  return { runId, transactionId: txId };
}

export function stopRun(runId) {
  const st = live.get(runId);
  if (!st || st.done) throw new HttpError(404, 'Run is not active');
  st.stopped = true;
  killTree(st.child);
  return { ok: true };
}

/** Subscribe to a run: replays stored events, then streams live ones. Returns an unsubscribe fn. */
export function subscribe(runId, onEvent) {
  const rows = db.prepare('SELECT seq, ts, event FROM claude_events WHERE run_id = ? ORDER BY seq').all(runId);
  for (const r of rows) onEvent({ seq: r.seq, ts: r.ts, event: JSON.parse(r.event) });
  const st = live.get(runId);
  if (!st || st.done) {
    onEvent(null);
    return () => {};
  }
  const lastSeq = rows.length ? rows[rows.length - 1].seq : -1;
  const fn = (e) => {
    if (e && e.seq <= lastSeq) return;
    onEvent(e);
  };
  st.listeners.add(fn);
  return () => st.listeners.delete(fn);
}

export function listRuns(repo, limit = 100) {
  return db
    .prepare(
      `SELECT id, repo, session_id, resumed_from, prompt, permission_mode, model, started, ended, status, cost_usd, num_turns, head_before, head_after, transaction_id
       FROM claude_runs WHERE repo = ? ORDER BY started DESC LIMIT ?`
    )
    .all(repo, limit);
}

export function getRun(runId) {
  const r = db.prepare('SELECT * FROM claude_runs WHERE id = ?').get(runId);
  if (!r) throw new HttpError(404, 'Run not found');
  r.active = !!live.get(runId) && !live.get(runId).done;
  return r;
}

export function activeRuns() {
  return [...live.entries()].filter(([, s]) => !s.done).map(([id, s]) => ({ id, repo: s.repo }));
}
