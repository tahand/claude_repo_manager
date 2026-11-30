import fs from 'node:fs';
import { Router } from 'express';
import { config } from './config.js';
import { run, resolveBinary, HttpError } from './exec.js';
import { listRepos, resolveRepo } from './repos.js';
import * as git from './git.js';
import * as gh from './github.js';
import * as claude from './claude.js';
import * as board from './board.js';
import * as R from './rules.js';
import { audited, blocked, record, snapshot, queryTransactions, getTransaction, listSnapshots, getSnapshot } from './audit.js';
import { db } from './db.js';

async function pMap(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (i < items.length) {
        const idx = i++;
        out[idx] = await fn(items[idx]);
      }
    })
  );
  return out;
}

export function api() {
  const r = Router();

  /** Attach repo name/path/rules to the request for every /repos/:repo route. */
  r.param('repo', (req, _res, next, name) => {
    try {
      req.repo = name;
      req.repoPath = resolveRepo(name);
      req.rules = R.loadRules(req.repoPath).rules;
      next();
    } catch (e) {
      next(e);
    }
  });

  const gitMut = (req, action, args, params, opts = {}) =>
    audited({ repo: req.repo, repoPath: req.repoPath, kind: 'git', action, cmd: config.settings.gitBin, args, params, ...opts });

  /* ---------------- settings & environment ---------------- */

  r.get('/settings', (_req, res) => res.json({ ...config.settings, dataDir: config.dataDir }));

  r.put('/settings', (req, res) => {
    const patch = {};
    for (const k of ['rootDir', 'claudeBin', 'ghBin', 'gitBin', 'snapshotIntervalMinutes']) if (k in req.body) patch[k] = req.body[k];
    if (patch.rootDir) {
      if (!fs.existsSync(patch.rootDir) || !fs.statSync(patch.rootDir).isDirectory()) throw new HttpError(400, `Not a directory: ${patch.rootDir}`);
    }
    const before = { ...config.settings };
    const s = config.update(patch);
    record({ kind: 'system', action: 'settings.update', params: { before, after: s }, status: 'ok' });
    res.json(s);
  });

  r.get('/tools', async (_req, res) => {
    const v = async (bin, args) => {
      const x = await run(resolveBinary(bin), args, { timeoutMs: 15_000 });
      return { ok: x.code === 0, text: (x.stdout || x.stderr).trim().split('\n')[0] };
    };
    const [gitV, ghV, ghAuth, claudeV] = await Promise.all([
      v(config.settings.gitBin, ['--version']),
      v(config.settings.ghBin, ['--version']),
      run(config.settings.ghBin, ['auth', 'status'], { timeoutMs: 15_000 }),
      v(config.settings.claudeBin, ['--version']),
    ]);
    const authText = (ghAuth.stdout + ghAuth.stderr).trim();
    res.json({
      git: gitV,
      gh: { ...ghV, authenticated: ghAuth.code === 0, projectScope: /'project'/.test(authText), auth: authText },
      claude: claudeV,
    });
  });

  /* ---------------- repos ---------------- */

  r.get('/repos', async (req, res) => {
    const repos = listRepos();
    if (req.query.summary) {
      const sums = await pMap(repos, 6, (x) => git.summary(x.path));
      repos.forEach((x, i) => Object.assign(x, sums[i]));
    }
    res.json({ rootDir: config.rootDir, repos, activeClaude: claude.activeRuns() });
  });

  r.get('/repos/:repo', async (req, res) => {
    const [status, remotes] = await Promise.all([git.status(req.repoPath), git.remotes(req.repoPath).catch(() => ({}))]);
    const rules = R.loadRules(req.repoPath);
    res.json({ name: req.repo, path: req.repoPath, status, remotes, rulesSource: rules.source, rulesError: rules.error, hasClaudeMd: !!rules.claudeMd });
  });

  r.get('/repos/:repo/status', async (req, res) => res.json(await git.status(req.repoPath)));
  r.get('/repos/:repo/branches', async (req, res) => res.json(await git.branches(req.repoPath)));
  r.get('/repos/:repo/stashes', async (req, res) => res.json(await git.stashList(req.repoPath)));
  r.get('/repos/:repo/log', async (req, res) => {
    const { ref, all, limit, skip, grep, author, file } = req.query;
    res.json(await git.log(req.repoPath, { ref, all: all === '1' || all === 'true', limit, skip, grep, author, file }));
  });
  r.get('/repos/:repo/commits/:sha', async (req, res) => res.json(await git.show(req.repoPath, req.params.sha)));
  r.get('/repos/:repo/diff', async (req, res) => {
    const { path: file, staged, untracked } = req.query;
    res.type('text/plain').send(await git.diffFile(req.repoPath, file, { staged: staged === '1', untracked: untracked === '1' }));
  });

  /* ---------------- git mutations ---------------- */

  r.post('/repos/:repo/git/:action', async (req, res) => {
    const b = req.body || {};
    const rules = req.rules;
    const a = req.params.action;
    const st = await git.status(req.repoPath);
    const remotes = await git.remotes(req.repoPath).catch(() => ({}));
    const remote = remotes.origin ? 'origin' : Object.keys(remotes)[0];
    let out;
    switch (a) {
      case 'stage':
        out = b.all ? await gitMut(req, 'stage', ['add', '-A'], { all: true }) : await gitMut(req, 'stage', ['add', '-A', '--', ...git.assertPaths(b.paths)], { paths: b.paths });
        break;
      case 'unstage':
        out = b.all
          ? await gitMut(req, 'unstage', ['reset', '-q'], { all: true })
          : await gitMut(req, 'unstage', ['reset', '-q', '--', ...git.assertPaths(b.paths)], { paths: b.paths });
        break;
      case 'discard': {
        const tracked = b.paths?.length ? git.assertPaths(b.paths) : [];
        const untracked = b.untracked?.length ? git.assertPaths(b.untracked) : [];
        if (!tracked.length && !untracked.length) throw new HttpError(400, 'Nothing to discard');
        if (tracked.length) out = await gitMut(req, 'discard', ['restore', '--worktree', '--', ...tracked], { paths: tracked });
        if (untracked.length) out = await gitMut(req, 'clean', ['clean', '-f', '--', ...untracked], { paths: untracked });
        break;
      }
      case 'commit': {
        const reason = R.checkCommit(rules, st.branch, b.message);
        if (reason) blocked({ repo: req.repo, kind: 'git', action: 'commit', params: { message: b.message, branch: st.branch }, reason });
        if (!st.staged) throw new HttpError(400, 'Nothing staged to commit.');
        out = await gitMut(req, 'commit', ['commit', '-m', b.message], { message: b.message, branch: st.branch, files: st.files.filter((f) => f.staged).map((f) => f.path) });
        break;
      }
      case 'switch': {
        git.assertRef(b.branch, 'branch');
        const reason = R.checkSwitch(rules, st);
        if (reason) blocked({ repo: req.repo, kind: 'git', action: 'switch', params: { from: st.branch, to: b.branch }, reason });
        const args = b.remote ? ['switch', '--track', b.branch] : ['switch', b.branch];
        out = await gitMut(req, 'switch', args, { from: st.branch, to: b.branch });
        break;
      }
      case 'create-branch': {
        git.assertRef(b.name, 'branch name');
        const chk = await run(config.settings.gitBin, ['check-ref-format', '--branch', b.name], { cwd: req.repoPath });
        if (chk.code !== 0) throw new HttpError(400, `Invalid branch name: ${b.name}`);
        const reason = R.checkBranchName(rules, b.name);
        if (reason) blocked({ repo: req.repo, kind: 'git', action: 'create-branch', params: { name: b.name }, reason });
        if (b.base) git.assertRef(b.base, 'base');
        const args = b.checkout === false ? ['branch', b.name] : ['switch', '-c', b.name];
        if (b.base) args.push(b.base);
        out = await gitMut(req, 'create-branch', args, { name: b.name, base: b.base || st.branch, checkout: b.checkout !== false });
        break;
      }
      case 'delete-branch': {
        git.assertRef(b.name, 'branch');
        const reason = R.checkDeleteBranch(rules, b.name);
        if (reason) blocked({ repo: req.repo, kind: 'git', action: 'delete-branch', params: { name: b.name }, reason });
        out = await gitMut(req, 'delete-branch', ['branch', b.force ? '-D' : '-d', b.name], { name: b.name, force: !!b.force });
        break;
      }
      case 'fetch':
        out = await gitMut(req, 'fetch', ['fetch', '--all', '--prune'], {}, { timeoutMs: 300_000 });
        break;
      case 'pull': {
        const mode = { 'ff-only': '--ff-only', rebase: '--rebase', merge: '--no-rebase' }[rules.git.pullStrategy] || '--ff-only';
        out = await gitMut(req, 'pull', ['pull', mode], { branch: st.branch, strategy: rules.git.pullStrategy }, { timeoutMs: 300_000 });
        break;
      }
      case 'push': {
        if (!st.branch) throw new HttpError(400, 'Cannot push a detached HEAD.');
        const reason = R.checkPush(rules, st.branch, !!b.force);
        if (reason) blocked({ repo: req.repo, kind: 'git', action: 'push', params: { branch: st.branch, force: !!b.force }, reason });
        if (!remote) throw new HttpError(400, 'This repo has no remote configured.');
        const args = ['push'];
        if (b.force) args.push('--force-with-lease');
        if (!st.upstream) args.push('-u', remote, st.branch);
        out = await gitMut(req, 'push', args, { branch: st.branch, force: !!b.force, setUpstream: !st.upstream }, { timeoutMs: 300_000 });
        break;
      }
      case 'stash':
        out = await gitMut(req, 'stash', ['stash', 'push', '-u', '-m', b.message || `portal stash ${new Date().toISOString()}`], { message: b.message });
        break;
      case 'stash-pop': {
        const ref = b.ref || 'stash@{0}';
        if (!/^stash@\{\d+\}$/.test(ref)) throw new HttpError(400, 'Invalid stash ref');
        out = await gitMut(req, 'stash-pop', ['stash', 'pop', ref], { ref });
        break;
      }
      default:
        throw new HttpError(404, `Unknown git action: ${a}`);
    }
    res.json({ ok: true, output: [out.stdout, out.stderr].filter(Boolean).join('\n').trim(), transactionId: out.transactionId });
  });

  /* ---------------- rules ---------------- */

  r.get('/repos/:repo/rules', (req, res) => res.json({ ...R.loadRules(req.repoPath), defaults: R.DEFAULT_RULES, file: R.RULES_FILE }));

  r.put('/repos/:repo/rules', async (req, res) => {
    const rules = req.body?.rules;
    if (!rules || typeof rules !== 'object' || Array.isArray(rules)) throw new HttpError(400, 'rules must be a JSON object');
    for (const p of [rules.git?.commitMessagePattern, rules.git?.branchNamePattern]) {
      if (p) {
        try {
          new RegExp(p);
        } catch (e) {
          throw new HttpError(400, `Invalid regex ${p}: ${e.message}`);
        }
      }
    }
    const before = R.loadRules(req.repoPath).raw;
    R.saveRules(req.repoPath, rules);
    const snap = await snapshot(req.repo, req.repoPath, 'rules:update');
    const id = record({ repo: req.repo, kind: 'system', action: 'rules.update', params: { file: R.RULES_FILE, rules }, output: before ? `previous:\n${before}` : null, status: 'ok', snapshotId: snap?.id, branch: snap?.branch, head: snap?.head });
    res.json({ ok: true, transactionId: id });
  });

  /* ---------------- GitHub ---------------- */

  r.get('/repos/:repo/github', async (req, res) => res.json(await gh.repoInfo(req.repoPath, { refresh: req.query.refresh === '1' })));
  r.get('/repos/:repo/github/prs', async (req, res) => res.json(await gh.pullRequests(req.repoPath, req.query.state || 'open')));
  r.get('/repos/:repo/github/prs/:n', async (req, res) => res.json(await gh.pullRequest(req.repoPath, req.params.n)));
  r.get('/repos/:repo/github/issues', async (req, res) => res.json(await gh.issues(req.repoPath, req.query.state || 'open')));
  r.get('/repos/:repo/github/runs', async (req, res) => res.json(await gh.workflowRuns(req.repoPath)));

  r.post('/repos/:repo/github/prs', async (req, res) => {
    const o = await gh.createPr(req.repo, req.repoPath, req.body || {});
    res.json({ ok: true, output: o.stdout.trim(), transactionId: o.transactionId });
  });

  r.post('/repos/:repo/github/prs/:n/merge', async (req, res) => {
    const rules = req.rules;
    const method = req.body?.method || rules.github.mergeMethod;
    const pr = await gh.pullRequest(req.repoPath, req.params.n);
    const reason = R.checkMerge(rules, method, pr);
    if (reason) blocked({ repo: req.repo, kind: 'github', action: 'pr.merge', params: { number: pr.number, method }, reason });
    const o = await gh.mergePr(req.repo, req.repoPath, pr.number, { method, deleteBranch: req.body?.deleteBranch ?? rules.github.deleteBranchOnMerge });
    res.json({ ok: true, output: (o.stdout + o.stderr).trim(), transactionId: o.transactionId });
  });

  r.post('/repos/:repo/github/issues', async (req, res) => {
    const o = await gh.createIssue(req.repo, req.repoPath, req.body || {});
    res.json({ ok: true, output: o.stdout.trim(), transactionId: o.transactionId });
  });

  r.post('/repos/:repo/github/issues/:n/state', async (req, res) => {
    const o = await gh.setIssueState(req.repo, req.repoPath, { number: req.params.n, state: req.body?.state });
    res.json({ ok: true, transactionId: o.transactionId });
  });

  r.post('/repos/:repo/github/comment', async (req, res) => {
    const o = await gh.comment(req.repo, req.repoPath, req.body || {});
    res.json({ ok: true, output: o.stdout.trim(), transactionId: o.transactionId });
  });

  /* ---------------- projects / kanban ---------------- */

  r.get('/repos/:repo/projects', async (req, res) => {
    const rules = req.rules;
    let github = [];
    let githubError = null;
    try {
      github = await gh.projects(req.repoPath);
    } catch (e) {
      githubError = e.message;
    }
    res.json({
      github,
      githubError,
      statusField: rules.projects.statusField,
      transitions: rules.projects.transitions,
      local: { stages: rules.projects.localStages, items: board.items(req.repo) },
    });
  });

  r.post('/repos/:repo/projects/github/move', async (req, res) => {
    const { projectId, itemId, to } = req.body || {};
    const rules = req.rules;
    const projects = await gh.projects(req.repoPath);
    const project = projects.find((p) => p.id === projectId);
    if (!project) throw new HttpError(404, 'Project not found on this repository');
    const field = project.fields.find((f) => f.name === (req.body.field || rules.projects.statusField));
    if (!field) throw new HttpError(400, `Project has no single-select field named "${rules.projects.statusField}"`);
    const item = project.items.find((i) => i.id === itemId);
    if (!item) throw new HttpError(404, 'Item not found in project');
    const option = field.options.find((o) => o.name === to || o.id === to);
    if (!option) throw new HttpError(400, `Unknown stage: ${to}`);
    const from = item.values[field.name]?.name ?? null;
    const reason = R.checkTransition(rules, from, option.name);
    if (reason) blocked({ repo: req.repo, kind: 'project', action: 'item.move', params: { source: 'github', project: project.title, item: item.title, from, to: option.name }, reason });
    const o = await gh.moveProjectItem(req.repo, req.repoPath, { projectId, itemId, fieldId: field.id, optionId: option.id, from, to: option.name, title: item.title });
    res.json({ ok: true, transactionId: o.transactionId });
  });

  r.post('/repos/:repo/projects/local/items', (req, res) => res.json(board.create(req.repo, req.rules, req.body || {})));
  r.patch('/repos/:repo/projects/local/items/:id', (req, res) => res.json(board.update(req.repo, req.rules, req.params.id, req.body || {})));
  r.delete('/repos/:repo/projects/local/items/:id', (req, res) => res.json(board.remove(req.repo, req.params.id)));

  /* ---------------- Claude Code ---------------- */

  r.post('/repos/:repo/claude/run', (req, res) => {
    const { prompt, sessionId, permissionMode, model } = req.body || {};
    const mode = permissionMode || req.rules.claude.permissionMode;
    const reason = R.checkPermissionMode(req.rules, mode);
    if (reason) blocked({ repo: req.repo, kind: 'claude', action: 'session.start', params: { prompt, permissionMode: mode }, reason });
    res.json(claude.startRun({ repo: req.repo, repoPath: req.repoPath, rules: req.rules, prompt, sessionId, permissionMode: mode, model }));
  });
  r.get('/repos/:repo/claude/runs', (req, res) => res.json(claude.listRuns(req.repo)));
  r.get('/claude/active', (_req, res) => res.json(claude.activeRuns()));
  r.get('/claude/runs/:id', (req, res) => res.json(claude.getRun(req.params.id)));
  r.post('/claude/runs/:id/stop', (req, res) => res.json(claude.stopRun(req.params.id)));
  r.get('/claude/runs/:id/events', (req, res) => {
    claude.getRun(req.params.id); // 404 if unknown
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    const ping = setInterval(() => res.write(': ping\n\n'), 20_000);
    const unsub = claude.subscribe(req.params.id, (e) => {
      if (e === null) {
        res.write('event: end\ndata: {}\n\n');
        clearInterval(ping);
        res.end();
      } else res.write(`data: ${JSON.stringify(e)}\n\n`);
    });
    req.on('close', () => {
      clearInterval(ping);
      unsub();
    });
  });

  /* ---------------- transaction log & snapshots ---------------- */

  r.get('/transactions', (req, res) => res.json(queryTransactions(req.query)));
  r.get('/transactions/export', (req, res) => {
    const rows = db.prepare('SELECT * FROM transactions ORDER BY id').all();
    res.setHeader('Content-Disposition', 'attachment; filename="transactions.jsonl"');
    res.type('application/x-ndjson').send(rows.map((x) => JSON.stringify(x)).join('\n'));
  });
  r.get('/transactions/:id', (req, res) => res.json(getTransaction(req.params.id)));
  r.get('/repos/:repo/snapshots', (req, res) => res.json(listSnapshots(req.repo, req.query)));
  r.post('/repos/:repo/snapshots', async (req, res) => res.json(await snapshot(req.repo, req.repoPath, 'manual', { force: true })));
  r.get('/snapshots/:id', (req, res) => {
    const s = getSnapshot(req.params.id);
    if (!s) throw new HttpError(404, 'Snapshot not found');
    res.json(s);
  });

  return r;
}
