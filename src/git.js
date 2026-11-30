import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { run, HttpError } from './exec.js';

const git = (cwd, args, opts) => run(config.settings.gitBin, args, { cwd, ...opts });

async function gitOk(cwd, args, opts) {
  const r = await git(cwd, args, opts);
  if (r.code !== 0) throw new HttpError(500, (r.stderr || r.stdout || `git ${args[0]} failed`).trim());
  return r.stdout;
}

const REF_RE = /^(?!-)(?!.*\.\.)[A-Za-z0-9._\/@{}^~+-]+$/;
export function assertRef(ref, what = 'ref') {
  if (typeof ref !== 'string' || !REF_RE.test(ref) || ref.length > 250) throw new HttpError(400, `Invalid ${what}: ${ref}`);
  return ref;
}

export function assertPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) throw new HttpError(400, 'paths must be a non-empty array');
  for (const p of paths) {
    if (typeof p !== 'string' || !p || path.isAbsolute(p) || p.split(/[\\/]/).includes('..')) {
      throw new HttpError(400, `Invalid path: ${p}`);
    }
  }
  return paths;
}

/* ---------------- read operations ---------------- */

export async function status(cwd) {
  const out = await gitOk(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all']);
  const res = { branch: null, oid: null, upstream: null, ahead: 0, behind: 0, files: [] };
  const toks = out.split('\0');
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (!t) continue;
    if (t.startsWith('# ')) {
      const sp = t.indexOf(' ', 2);
      const key = t.slice(2, sp);
      const val = t.slice(sp + 1);
      if (key === 'branch.oid') res.oid = val === '(initial)' ? null : val;
      else if (key === 'branch.head') res.branch = val === '(detached)' ? null : val;
      else if (key === 'branch.upstream') res.upstream = val;
      else if (key === 'branch.ab') {
        const m = val.match(/\+(\d+) -(\d+)/);
        if (m) [res.ahead, res.behind] = [Number(m[1]), Number(m[2])];
      }
      continue;
    }
    const parts = t.split(' ');
    const type = parts[0];
    if (type === '1') {
      res.files.push(fileEntry(parts[1], parts.slice(8).join(' ')));
    } else if (type === '2') {
      const f = fileEntry(parts[1], parts.slice(9).join(' '));
      f.orig = toks[++i];
      res.files.push(f);
    } else if (type === 'u') {
      res.files.push({ ...fileEntry(parts[1], parts.slice(10).join(' ')), conflict: true });
    } else if (type === '?') {
      res.files.push({ path: t.slice(2), x: '?', y: '?', staged: false, unstaged: false, untracked: true });
    }
  }
  res.detached = res.branch === null;
  res.staged = res.files.filter((f) => f.staged).length;
  res.unstaged = res.files.filter((f) => f.unstaged).length;
  res.untracked = res.files.filter((f) => f.untracked).length;
  res.conflicts = res.files.filter((f) => f.conflict).length;
  res.clean = res.files.length === 0;
  res.operation = currentOperation(cwd);
  return res;
}

function fileEntry(xy, p) {
  const [x, y] = xy;
  return { path: p, x, y, staged: x !== '.', unstaged: y !== '.', untracked: false };
}

function currentOperation(cwd) {
  const gd = path.join(cwd, '.git');
  try {
    if (!fs.statSync(gd).isDirectory()) return null;
  } catch {
    return null;
  }
  if (fs.existsSync(path.join(gd, 'MERGE_HEAD'))) return 'merge';
  if (fs.existsSync(path.join(gd, 'rebase-merge')) || fs.existsSync(path.join(gd, 'rebase-apply'))) return 'rebase';
  if (fs.existsSync(path.join(gd, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
  return null;
}

export async function branches(cwd) {
  const fmt = [
    '%(refname)',
    '%(refname:short)',
    '%(objectname:short)',
    '%(upstream:short)',
    '%(upstream:track,nobracket)',
    '%(committerdate:iso-strict)',
    '%(authorname)',
    '%(subject)',
    '%(HEAD)',
  ].join('%1f');
  const out = await gitOk(cwd, ['for-each-ref', `--format=${fmt}`, '--sort=-committerdate', 'refs/heads', 'refs/remotes']);
  const local = [];
  const remote = [];
  for (const line of out.split('\n')) {
    if (!line) continue;
    const [ref, name, sha, upstream, track, date, author, subject, head] = line.split('\x1f');
    if (ref.endsWith('/HEAD')) continue;
    const b = { name, sha, upstream: upstream || null, date, author, subject, current: head === '*' };
    b.gone = track === 'gone';
    b.ahead = Number(track.match(/ahead (\d+)/)?.[1] || 0);
    b.behind = Number(track.match(/behind (\d+)/)?.[1] || 0);
    if (ref.startsWith('refs/heads/')) local.push(b);
    else remote.push(b);
  }
  const localNames = new Set(local.map((b) => b.upstream).filter(Boolean));
  for (const r of remote) r.tracked = localNames.has(r.name);
  return { local, remote };
}

export async function log(cwd, { ref, all, limit = 100, skip = 0, grep, author, file } = {}) {
  const args = [
    'log',
    '--format=%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%D%x1f%s%x1e',
    `--max-count=${Math.min(Number(limit) || 100, 500)}`,
    `--skip=${Number(skip) || 0}`,
  ];
  if (grep) args.push(`--grep=${grep}`, '-i');
  if (author) args.push(`--author=${author}`);
  if (all) args.push('--all');
  args.push('--end-of-options');
  if (ref && !all) args.push(assertRef(ref));
  if (file) args.push('--', ...assertPaths([file]));
  const r = await git(cwd, args);
  if (r.code !== 0) {
    if (/does not have any commits|bad default revision|unknown revision/i.test(r.stderr)) return [];
    throw new HttpError(500, r.stderr.trim());
  }
  return r.stdout
    .split('\x1e')
    .map((s) => s.replace(/^\n/, ''))
    .filter(Boolean)
    .map((rec) => {
      const [sha, short, parents, author, email, date, refs, subject] = rec.split('\x1f');
      return {
        sha,
        short,
        parents: parents ? parents.split(' ') : [],
        author,
        email,
        date,
        refs: refs ? refs.split(', ').filter(Boolean) : [],
        subject,
      };
    });
}

export async function show(cwd, sha) {
  assertRef(sha, 'commit');
  const meta = await gitOk(cwd, ['show', '--no-patch', '--format=%H%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%cI%x1f%B', '--end-of-options', sha]);
  const [full, parents, author, email, date, committer, cdate, body] = meta.split('\x1f');
  const stat = await gitOk(cwd, ['show', '--format=', '--numstat', '--end-of-options', sha]);
  const files = stat
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [add, del, ...p] = l.split('\t');
      return { path: p.join('\t'), additions: add === '-' ? null : Number(add), deletions: del === '-' ? null : Number(del) };
    });
  let patch = await gitOk(cwd, ['show', '--format=', '--patch', '--end-of-options', sha]);
  const truncated = patch.length > 400_000;
  if (truncated) patch = patch.slice(0, 400_000);
  return { sha: full, parents: parents ? parents.split(' ') : [], author, email, date, committer, committerDate: cdate, message: body.trim(), files, patch, truncated };
}

export async function diffFile(cwd, file, { staged, untracked } = {}) {
  assertPaths([file]);
  if (untracked) {
    const full = path.join(cwd, file);
    const st = fs.statSync(full);
    if (st.size > 300_000) return `(untracked file, ${st.size} bytes — too large to preview)`;
    const text = fs.readFileSync(full, 'utf8');
    return `new file: ${file}\n` + text.split('\n').map((l) => `+${l}`).join('\n');
  }
  const args = ['diff'];
  if (staged) args.push('--cached');
  args.push('--', file);
  return gitOk(cwd, args);
}

export async function stashList(cwd) {
  const out = await gitOk(cwd, ['stash', 'list', '--format=%gd%x1f%aI%x1f%gs']);
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [ref, date, subject] = l.split('\x1f');
      return { ref, date, subject };
    });
}

export async function remotes(cwd) {
  const out = await gitOk(cwd, ['remote', '-v']);
  const map = {};
  for (const l of out.split('\n')) {
    const m = l.match(/^(\S+)\s+(\S+)\s+\((fetch|push)\)/);
    if (m) map[m[1]] = m[2];
  }
  return map;
}

/** Cheap summary used for the repo list. */
export async function summary(cwd) {
  try {
    const s = await status(cwd);
    return {
      branch: s.branch,
      oid: s.oid,
      upstream: s.upstream,
      ahead: s.ahead,
      behind: s.behind,
      changes: s.files.length,
      conflicts: s.conflicts,
      operation: s.operation,
    };
  } catch (e) {
    return { error: e.message };
  }
}
