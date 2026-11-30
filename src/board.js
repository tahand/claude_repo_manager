import { db, now } from './db.js';
import { record, blocked } from './audit.js';
import { checkTransition } from './rules.js';
import { HttpError } from './exec.js';

/**
 * Local kanban board, for repos that don't use GitHub Projects (or for items that
 * shouldn't live on GitHub). Stored in the portal database, not in the repo.
 */
export function items(repo) {
  return db.prepare('SELECT * FROM local_items WHERE repo = ? ORDER BY updated DESC').all(repo);
}

function get(repo, id) {
  const it = db.prepare('SELECT * FROM local_items WHERE repo = ? AND id = ?').get(repo, Number(id));
  if (!it) throw new HttpError(404, 'Item not found');
  return it;
}

export function create(repo, rules, { title, body = '', stage }) {
  if (!title || !title.trim()) throw new HttpError(400, 'Title is required');
  const stages = rules.projects.localStages;
  const st = stage && stages.includes(stage) ? stage : stages[0];
  const ts = now();
  const r = db.prepare('INSERT INTO local_items (repo, title, body, stage, created, updated) VALUES (?, ?, ?, ?, ?, ?)').run(repo, title.trim(), body, st, ts, ts);
  const id = Number(r.lastInsertRowid);
  const txId = record({ repo, kind: 'project', action: 'item.create', params: { source: 'local', id, title, stage: st }, status: 'ok' });
  return { id, transactionId: txId };
}

export function update(repo, rules, id, { title, body, stage }) {
  const it = get(repo, id);
  const changes = {};
  if (stage !== undefined && stage !== it.stage) {
    if (!rules.projects.localStages.includes(stage)) throw new HttpError(400, `Unknown stage: ${stage}`);
    const reason = checkTransition(rules, it.stage, stage);
    if (reason) blocked({ repo, kind: 'project', action: 'item.move', params: { source: 'local', id: it.id, title: it.title, from: it.stage, to: stage }, reason });
    changes.stage = stage;
  }
  if (title !== undefined && title !== it.title) changes.title = title;
  if (body !== undefined && body !== it.body) changes.body = body;
  if (!Object.keys(changes).length) return { unchanged: true };
  const ts = now();
  db.prepare('UPDATE local_items SET title = ?, body = ?, stage = ?, updated = ? WHERE id = ?').run(
    changes.title ?? it.title,
    changes.body ?? it.body,
    changes.stage ?? it.stage,
    ts,
    it.id
  );
  const action = changes.stage ? 'item.move' : 'item.edit';
  const txId = record({
    repo,
    kind: 'project',
    action,
    params: { source: 'local', id: it.id, title: changes.title ?? it.title, ...(changes.stage ? { from: it.stage, to: changes.stage } : {}), changed: Object.keys(changes) },
    status: 'ok',
  });
  return { transactionId: txId };
}

export function remove(repo, id) {
  const it = get(repo, id);
  db.prepare('DELETE FROM local_items WHERE id = ?').run(it.id);
  return { transactionId: record({ repo, kind: 'project', action: 'item.delete', params: { source: 'local', id: it.id, title: it.title, stage: it.stage }, status: 'ok' }) };
}
